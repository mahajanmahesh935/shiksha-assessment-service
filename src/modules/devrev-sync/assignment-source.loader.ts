import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Test } from '../tests/entities/test.entity';
import { TestQuestion } from '../tests/entities/test-question.entity';
import { TestAttempt } from '../tests/entities/test-attempt.entity';
import { TestUserAnswer } from '../tests/entities/test-user-answer.entity';
import { QuestionStatus } from '../questions/entities/question.entity';
import { SectionStatus } from '../tests/dto/create-section.dto';
import {
  AnswerSource,
  AttemptSource,
  NumberingLink,
  QuestionSource,
  assignQuestionNumbers,
} from './assignment-payloads';

/** The test fields the sync needs. */
export type SyncTest = Pick<
  Test,
    | 'testId'
  | 'title'
  | 'type'
  | 'status'
  | 'syncToDevrev'
  | 'tenantId'
  | 'organisationId'
  | 'gradingType'
  | 'contextType'
  | 'contextId'
>;

interface LinkRow {
  testQuestionId: string;
  questionId: string;
  ordering: number;
  isConditional: boolean;
  syncToDevrev: boolean;
  devrevQuestionNumber: number | null;
  sectionOrdering: number | null;
  sectionStatus: string | null;
  questionText: string | null;
  questionStatus: string | null;
  questionType: string | null;
  parentId: string | null;
}

/**
 * Reads everything one sync job needs from the assessment database. Read-only
 * except for ensureQuestionNumbers, which freezes question numbers the first
 * time a test syncs.
 */
@Injectable()
export class AssignmentSourceLoader {
  private readonly logger = new Logger('DevRevSync');

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Test) private readonly testRepository: Repository<Test>,
    @InjectRepository(TestAttempt) private readonly attemptRepository: Repository<TestAttempt>,
    @InjectRepository(TestUserAnswer) private readonly answerRepository: Repository<TestUserAnswer>,
  ) {}

  loadTest(testId: string): Promise<SyncTest | null> {
    return this.testRepository.findOne({
      where: { testId },
      select: [
        'testId',
        'title',
        'type',
        'status',
        'syncToDevrev',
        'tenantId',
        'organisationId',
        'gradingType',
        'contextType',
        'contextId',
      ],
    });
  }

  /**
   * Gives every link of the test a frozen devrevQuestionNumber, if any lacks
   * one. Runs under a row lock on the test, so two jobs can't number the same
   * test at once. Existing numbers never change.
   */
  async ensureQuestionNumbers(testId: string): Promise<void> {
    const missing = await this.dataSource
      .getRepository(TestQuestion)
      .createQueryBuilder('tq')
      .where('tq.testId = :testId', { testId })
      .andWhere('tq.devrevQuestionNumber IS NULL')
      .getCount();
    if (missing === 0) return;

    await this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT 1 FROM "tests" WHERE "testId" = $1 FOR UPDATE', [testId]);
      const links = await this.linkRows(manager, testId);
      const numbers = assignQuestionNumbers(links.map(toNumberingLink));
      for (const [testQuestionId, devrevQuestionNumber] of numbers) {
        await manager.update(TestQuestion, { testQuestionId }, { devrevQuestionNumber });
      }
      if (numbers.size > 0) {
        this.logger.log(`test ${testId}: froze DevRev question numbers for ${numbers.size} question(s)`);
      }
    });
  }

  /**
   * Every question of the test with its frozen number and its effective sync
   * flag: the test's flag, the link's flag and, for a conditional question,
   * its parent link's flag.
   */
  async loadQuestions(test: SyncTest): Promise<QuestionSource[]> {
    const links = await this.linkRows(this.dataSource.manager, test.testId);
    const flagByQuestion = new Map(links.map((l) => [l.questionId, l.syncToDevrev]));
    const out: QuestionSource[] = [];
    for (const link of links) {
      if (link.devrevQuestionNumber === null || link.devrevQuestionNumber === undefined) {
        this.logger.warn(`test ${test.testId}: link ${link.testQuestionId} has no question number yet; skipped`);
        continue;
      }
      const parent = childParent(link);
      const parentSynced = parent ? flagByQuestion.get(parent) !== false : true;
      out.push({
        questionId: link.questionId,
        number: link.devrevQuestionNumber,
        text: link.questionText ?? '',
        type: link.questionType ?? undefined,
        isTopLevel: !parent,
        archived:
          link.questionStatus === QuestionStatus.ARCHIVED || link.sectionStatus === SectionStatus.ARCHIVED,
        synced: test.syncToDevrev === true && link.syncToDevrev !== false && parentSynced,
      });
    }
    return out;
  }

  /** The learner's latest attempt: the highest attempt number. */
  async latestAttempt(testId: string, userId: string): Promise<AttemptSource | null> {
    const attempt = await this.attemptRepository.findOne({
      where: { testId, userId },
      select: ['attemptId', 'userId', 'status', 'submittedAt', 'attempt', 'startedAt'],
      order: { attempt: 'DESC', startedAt: 'DESC' },
    });
    return attempt
      ? { attemptId: attempt.attemptId, userId: attempt.userId, status: attempt.status, submittedAt: attempt.submittedAt }
      : null;
  }

  async loadAnswers(attemptId: string): Promise<AnswerSource[]> {
    const answers = await this.answerRepository.find({
      where: { attemptId },
      select: ['questionId', 'answer', 'aiScore', 'aiFeedback', 'aiReviewStatus', 'aiGeneratedAt'],
    });
    return answers.map((a) => ({
      questionId: a.questionId,
      answer: a.answer,
      aiScore: a.aiScore,
      aiFeedback: a.aiFeedback,
      aiReviewStatus: a.aiReviewStatus,
      aiGeneratedAt: a.aiGeneratedAt,
    }));
  }

  /**
   * Option texts by option ID for the given questions, so survey answers can
   * be sent as the options the learner picked instead of their IDs.
   */
  async loadOptionTexts(questionIds: string[]): Promise<Map<string, string>> {
    if (questionIds.length === 0) return new Map();
    const rows = await this.dataSource
      .createQueryBuilder()
      .select(['o."questionOptionId" AS "id"', 'o."text" AS "text"'])
      .from('questionOptions', 'o')
      .where('o."questionId" IN (:...questionIds)', { questionIds })
      .getRawMany<{ id: string; text: string | null }>();
    return new Map(rows.map((r) => [r.id, (r.text ?? '').trim()]));
  }

  /** The test's syncToDevrev flag, or null if the test doesn't exist. */
  async testSyncFlag(testId: string): Promise<boolean | null> {
    const test = await this.testRepository.findOne({ where: { testId }, select: ['testId', 'syncToDevrev'] });
    return test ? test.syncToDevrev === true : null;
  }

  /** Learners with at least one attempt on the test (for re-syncs after a flag change). */
  async userIdsWithAttempts(testId: string): Promise<string[]> {
    const rows = await this.attemptRepository
      .createQueryBuilder('a')
      .select('DISTINCT a.userId', 'userId')
      .where('a.testId = :testId', { testId })
      .getRawMany<{ userId: string }>();
    return rows.map((r) => r.userId);
  }

  /** testId and userId of an attempt (the AI feedback hooks only know the attempt). */
  async attemptOwner(attemptId: string): Promise<{ testId: string; userId: string } | null> {
    const attempt = await this.attemptRepository.findOne({
      where: { attemptId },
      select: ['testId', 'userId'],
    });
    return attempt ? { testId: attempt.testId, userId: attempt.userId } : null;
  }

  /** All links of the test, archived and excluded ones included. */
  private linkRows(manager: EntityManager, testId: string): Promise<LinkRow[]> {
    return manager
      .getRepository(TestQuestion)
      .createQueryBuilder('tq')
      .leftJoin('testSections', 's', 's.sectionId = tq.sectionId')
      .leftJoin('questions', 'q', 'q.questionId = tq.questionId')
      .select([
        'tq.testQuestionId AS "testQuestionId"',
        'tq.questionId AS "questionId"',
        'tq.ordering AS "ordering"',
        'tq.isConditional AS "isConditional"',
        'tq.syncToDevrev AS "syncToDevrev"',
        'tq.devrevQuestionNumber AS "devrevQuestionNumber"',
        's.ordering AS "sectionOrdering"',
        's.status AS "sectionStatus"',
        'q.text AS "questionText"',
        'q.status AS "questionStatus"',
        'q.type AS "questionType"',
        'q.parentId AS "parentId"',
      ])
      .where('tq.testId = :testId', { testId })
      .getRawMany<LinkRow>();
  }
}

/** The parent question of a conditional link, or null for a top-level one. */
function childParent(link: LinkRow): string | null {
  return link.isConditional && link.parentId ? link.parentId : null;
}

function toNumberingLink(link: LinkRow): NumberingLink {
  return {
    testQuestionId: link.testQuestionId,
    questionId: link.questionId,
    sectionOrdering: Number(link.sectionOrdering ?? 0),
    ordering: Number(link.ordering ?? 0),
    parentQuestionId: childParent(link),
    devrevQuestionNumber: link.devrevQuestionNumber === null ? null : Number(link.devrevQuestionNumber),
  };
}
