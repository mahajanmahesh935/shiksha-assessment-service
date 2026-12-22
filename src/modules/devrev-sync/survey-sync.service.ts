import { Injectable, Logger } from '@nestjs/common';
import { AssignmentSourceLoader, SyncTest } from './assignment-source.loader';
import { DevRevRecordService, ParentMissingError } from './devrev-record.service';
import { DevRevLeafType } from './entities/devrev-sync.entity';
import { buildSurveyPayloads, withSubmissionRef } from './survey-payloads';

export type SurveySyncOutcome =
  | { status: 'skipped'; reason: string }
  | {
      status: 'synced';
      kind: 'survey';
      submissionChanged: boolean;
      answers: number;
      answersChanged: number;
    };

/**
 * Syncs one learner's latest attempt at one ELP survey form (a test with
 * contextType PATHWAY and no contextId): one elp_survey_submission and one
 * elp_survey_answer per answered, synced question. Survey forms have no
 * cohort, so nothing is looked up in the LMS; the only parent is the Rev User.
 *
 * Called by AssignmentSyncService once it has loaded the test and checked
 * its flag and type. Errors are thrown for the queue, as for assignments.
 */
@Injectable()
export class SurveySyncService {
  private readonly logger = new Logger('DevRevSync');

  constructor(
    private readonly loader: AssignmentSourceLoader,
    private readonly records: DevRevRecordService,
  ) {}

  async syncLearnerTest(userId: string, test: SyncTest): Promise<SurveySyncOutcome> {
    const testId = test.testId;
    const attempt = await this.loader.latestAttempt(testId, userId);
    if (!attempt) {
      this.logger.log(`asmt:${userId}:${testId} skipped: no attempt`);
      return { status: 'skipped', reason: 'no attempt' };
    }

    await this.loader.ensureQuestionNumbers(testId);
    const [questions, answers] = await Promise.all([
      this.loader.loadQuestions(test),
      this.loader.loadAnswers(attempt.attemptId),
    ]);
    const optionTexts = await this.loader.loadOptionTexts(
      questions.filter((q) => q.synced).map((q) => q.questionId),
    );

    let revUserId: string;
    try {
      revUserId = await this.records.resolveRevUser(userId);
    } catch (error) {
      // No Rev User yet: the user service creates it. Skip without a FAILED
      // row or a retry; a backfill or the learner's next change syncs it.
      if (error instanceof ParentMissingError) {
        const reason = `waiting for ${error.message}`;
        this.logger.log(`asmt:${userId}:${testId} skipped: ${reason}`);
        return { status: 'skipped', reason };
      }
      throw error;
    }

    const payloads = buildSurveyPayloads(
      { testId, testTitle: test.title, questions, attempt, answers, optionTexts },
      revUserId,
    );

    const submission = await this.records.upsertCustomObject({
      leafType: DevRevLeafType.ELP_SURVEY_SUBMISSION,
      uniqueKey: payloads.submission.uniqueKey,
      externalId: payloads.submission.externalId,
      title: payloads.submission.title,
      fields: payloads.submission.fields,
      userId,
      cohortId: null,
      testId,
    });

    let answersChanged = 0;
    for (const draft of payloads.answers) {
      const answer = await this.records.upsertCustomObject({
        leafType: DevRevLeafType.ELP_SURVEY_ANSWER,
        uniqueKey: draft.uniqueKey,
        externalId: draft.externalId,
        title: draft.title,
        fields: withSubmissionRef(draft, submission.devrevId),
        userId,
        cohortId: null,
        testId,
        questionId: draft.questionId,
      });
      if (!answer.unchanged) answersChanged++;
    }

    this.logger.log(
      `asmt:${userId}:${testId} synced as survey: submission ${submission.unchanged ? 'unchanged' : 'written'}, ` +
        `${payloads.answers.length} answer(s), ${answersChanged} written`,
    );
    return {
      status: 'synced',
      kind: 'survey',
      submissionChanged: !submission.unchanged,
      answers: payloads.answers.length,
      answersChanged,
    };
  }
}
