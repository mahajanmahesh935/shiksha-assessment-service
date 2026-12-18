import { Injectable, Logger } from '@nestjs/common';
import { TestType } from '../tests/entities/test.entity';
import { AssignmentSourceLoader } from './assignment-source.loader';
import { buildAssignmentPayloads, withAssignmentRef } from './assignment-payloads';
import { DevRevRecordService, ParentMissingError } from './devrev-record.service';
import { DevRevSyncConfig } from './devrev-sync.config';
import { assignmentKeys } from './devrev-keys';
import { DevRevLeafType } from './entities/devrev-sync.entity';
import { TestContextProvider } from './test-context.provider';
import { SurveySyncOutcome, SurveySyncService } from './survey-sync.service';

/** Which DevRev objects a test syncs to, by its context. */
export type SyncKind = 'assignment' | 'survey' | 'none';

/**
 * No context: an ALP assignment (cohort context from the LMS).
 * PATHWAY with no contextId: an ELP survey form, the same for every pathway.
 * Anything else (EVENT, or PATHWAY for one pathway): not synced.
 */
export function syncKind(test: { contextType?: string | null; contextId?: string | null }): SyncKind {
  const contextType = (test.contextType ?? '').trim().toUpperCase();
  if (!contextType) return 'assignment';
  if (contextType === 'PATHWAY' && !test.contextId) return 'survey';
  return 'none';
}

export type SyncOutcome =
  | { status: 'skipped'; reason: string }
  | {
      status: 'synced';
      cohortId: string;
      assignmentChanged: boolean;
      responses: number;
      responsesChanged: number;
    }
  | SurveySyncOutcome;

/**
 * Syncs one learner's latest attempt at one test: one alp_assignment and one
 * alp_assignment_response per answered, synced question. ELP survey forms
 * are handed to SurveySyncService (see syncKind). Reads current state
 * every time, so repeated or late jobs converge on the same result.
 *
 * Errors are thrown for the queue: DevRevApiError (retryable or not),
 * ParentMissingError and TestContextUnavailableError (retryable), database
 * errors (retryable).
 */
@Injectable()
export class AssignmentSyncService {
  private readonly logger = new Logger('DevRevSync');

  constructor(
    private readonly config: DevRevSyncConfig,
    private readonly loader: AssignmentSourceLoader,
    private readonly contexts: TestContextProvider,
    private readonly records: DevRevRecordService,
    private readonly surveys: SurveySyncService,
  ) {}

  async syncLearnerTest(userId: string, testId: string): Promise<SyncOutcome> {
    const skip = (reason: string): SyncOutcome => {
      this.logger.log(`asmt:${userId}:${testId} skipped: ${reason}`);
      return { status: 'skipped', reason };
    };

    if (!this.config.canRun) return skip('sync is off');

    const test = await this.loader.loadTest(testId);
    if (!test) return skip('test not found');
    if (!test.syncToDevrev) return skip('test flag syncToDevrev is off');
    if (test.type !== TestType.PLAIN) return skip(`test type ${test.type} is not synced`);

    const kind = syncKind(test);
    if (kind === 'survey') return this.surveys.syncLearnerTest(userId, test);
    if (kind === 'none') {
      return skip(`context ${test.contextType}${test.contextId ? ' for one pathway or event' : ''} is not synced`);
    }

    const context = await this.contexts.getContext(testId, test.tenantId, test.organisationId);
    if (!context) return skip('no cohort context for this test');
    if (context.isFinalAssessment) return skip('final assessment');

    const attempt = await this.loader.latestAttempt(testId, userId);
    if (!attempt) return skip('no attempt');

    await this.loader.ensureQuestionNumbers(testId);
    const [questions, answers] = await Promise.all([
      this.loader.loadQuestions(test),
      this.loader.loadAnswers(attempt.attemptId),
    ]);
    const optionTexts = await this.loader.loadOptionTexts(
      questions.filter((q) => q.synced).map((q) => q.questionId),
    );

    const cohortId = context.cohortId;
    let refs;
    try {
      const revUserId = await this.records.resolveRevUser(userId);
      const cohortDevrevId = await this.records.resolveCohort(cohortId);
      const enrollmentDevrevId = await this.records.resolveEnrollment(userId, cohortId, revUserId, cohortDevrevId);
      refs = { revUserId, cohortDevrevId, enrollmentDevrevId };
    } catch (error) {
      if (error instanceof ParentMissingError) {
        // Visible in /status and picked up by cron/retry-failed.
        await this.records.markWaiting(
          DevRevLeafType.ALP_ASSIGNMENT,
          assignmentKeys(userId, cohortId, testId).externalId,
          userId,
          { cohortId, testId },
          `waiting for parent: ${error.message}`,
        );
      }
      throw error;
    }

    const payloads = buildAssignmentPayloads(
      {
        testId,
        testTitle: test.title,
        cohortId,
        moduleId: context.moduleId,
        moduleTitle: context.moduleTitle,
        questions,
        attempt,
        answers,
        optionTexts,
      },
      refs,
    );

    const assignment = await this.records.upsertCustomObject({
      leafType: DevRevLeafType.ALP_ASSIGNMENT,
      uniqueKey: payloads.assignment.uniqueKey,
      externalId: payloads.assignment.externalId,
      title: payloads.assignment.title,
      fields: payloads.assignment.fields,
      userId,
      cohortId,
      testId,
    });

    let responsesChanged = 0;
    for (const draft of payloads.responses) {
      const response = await this.records.upsertCustomObject({
        leafType: DevRevLeafType.ALP_ASSIGNMENT_RESPONSE,
        uniqueKey: draft.uniqueKey,
        externalId: draft.externalId,
        title: draft.title,
        fields: withAssignmentRef(draft, assignment.devrevId),
        userId,
        cohortId,
        testId,
        questionId: draft.questionId,
      });
      if (!response.unchanged) responsesChanged++;
    }

    this.logger.log(
      `asmt:${userId}:${testId} synced: cohort ${cohortId}, assignment ${assignment.unchanged ? 'unchanged' : 'written'}, ` +
        `${payloads.responses.length} response(s), ${responsesChanged} written`,
    );
    return {
      status: 'synced',
      cohortId,
      assignmentChanged: !assignment.unchanged,
      responses: payloads.responses.length,
      responsesChanged,
    };
  }
}
