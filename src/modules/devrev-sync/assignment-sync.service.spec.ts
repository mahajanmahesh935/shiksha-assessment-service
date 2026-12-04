import { Logger } from '@nestjs/common';
import { AssignmentSyncService } from './assignment-sync.service';
import { ParentMissingError } from './devrev-record.service';
import { DevRevLeafType } from './entities/devrev-sync.entity';
import { StubTestContextProvider } from './test-context.provider';
import { testConfig } from './devrev-sync.testing';
import { TestType } from '../tests/entities/test.entity';

const ctx = { cohortId: 'c1', week: 2, moduleTitle: 'Module 2', isFinalAssessment: false };

function setup(
  opts: {
    env?: Record<string, string>;
    test?: any;
    context?: any;
    attempt?: any;
    parentMissing?: boolean;
  } = {},
) {
  const test =
    opts.test === undefined
      ? {
          testId: 't1',
          title: 'Reflection (Copy)',
          type: TestType.PLAIN,
          syncToDevrev: true,
          tenantId: 'ten',
          organisationId: 'org',
        }
      : opts.test;
  const loader = {
    loadTest: jest.fn().mockResolvedValue(test),
    ensureQuestionNumbers: jest.fn().mockResolvedValue(undefined),
    loadQuestions: jest.fn().mockResolvedValue([
      { questionId: 'q1', number: 1, text: 'Q1', isTopLevel: true, archived: false, synced: true },
      { questionId: 'q2', number: 2, text: 'Q2', isTopLevel: true, archived: false, synced: false },
    ]),
    latestAttempt: jest
      .fn()
      .mockResolvedValue(
        opts.attempt === undefined
          ? { attemptId: 'a1', userId: 'u1', status: 'I', submittedAt: null }
          : opts.attempt,
      ),
    loadAnswers: jest.fn().mockResolvedValue([
      { questionId: 'q1', answer: '{"text":"one"}', aiScore: null, aiFeedback: null, aiReviewStatus: null, aiGeneratedAt: null },
      { questionId: 'q2', answer: '{"text":"two"}', aiScore: null, aiFeedback: null, aiReviewStatus: null, aiGeneratedAt: null },
    ]),
  };
  const calls: string[] = [];
  const records = {
    resolveRevUser: jest.fn(async () => {
      calls.push('revu');
      if (opts.parentMissing) throw new ParentMissingError(DevRevLeafType.REV_USER, 'u1');
      return 'don:revu';
    }),
    resolveCohort: jest.fn(async () => (calls.push('cohort'), 'don:coh')),
    resolveEnrollment: jest.fn(async () => (calls.push('enrollment'), 'don:enr')),
    markWaiting: jest.fn(),
    upsertCustomObject: jest.fn(async (input: any) => {
      calls.push(input.leafType);
      return { devrevId: input.leafType === 'alp_assignment' ? 'don:asgn' : 'don:rsp', unchanged: false };
    }),
  };
  const contexts = new StubTestContextProvider({ t1: opts.context === undefined ? ctx : opts.context });
  const service = new AssignmentSyncService(
    testConfig(opts.env),
    loader as any,
    contexts,
    records as any,
  );
  return { service, loader, records, contexts, calls };
}

describe('AssignmentSyncService', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('resolves parents first, then writes the assignment, then one response per synced answer', async () => {
    const { service, records, calls, loader } = setup();
    const out = await service.syncLearnerTest('u1', 't1');
    expect(out).toEqual({ status: 'synced', cohortId: 'c1', assignmentChanged: true, responses: 1, responsesChanged: 1 });
    expect(calls).toEqual(['revu', 'cohort', 'enrollment', 'alp_assignment', 'alp_assignment_response']);
    expect(loader.ensureQuestionNumbers).toHaveBeenCalledWith('t1');
    expect(records.resolveEnrollment).toHaveBeenCalledWith('u1', 'c1', 'don:revu', 'don:coh');

    const [assignment, response] = records.upsertCustomObject.mock.calls.map((c) => c[0]);
    expect(assignment).toMatchObject({ uniqueKey: 'ASGN:u1:c1:t1', testId: 't1', cohortId: 'c1' });
    expect(assignment.fields).toMatchObject({ assignment_name: 'Reflection', week: 2, submitted: false });
    expect(response).toMatchObject({ uniqueKey: 'ARSP:u1:c1:t1:Q1', questionId: 'q1' });
    expect(response.fields.alp_assignment).toBe('don:asgn');
  });

  it.each([
    ['the test flag is off', { test: { testId: 't1', type: TestType.PLAIN, syncToDevrev: false } }, /flag/],
    ['the test is missing', { test: null }, /not found/],
    ['the test is rule based', { test: { testId: 't1', type: TestType.RULE_BASED, syncToDevrev: true } }, /rule_based/],
    ['the LMS has no context', { context: null }, /no cohort context/],
    ['it is the final assessment', { context: { ...ctx, isFinalAssessment: true } }, /final assessment/],
    ['the cohort is not allowed', { env: { DEVREV_SYNC_COHORT_ALLOWLIST: 'other' } }, /ALLOWLIST/],
    ['there is no attempt', { attempt: null }, /no attempt/],
    ['the assignment switch is off', { env: { DEVREV_SYNC_ASSIGNMENT: 'false' } }, /off/],
  ])('skips when %s, writing nothing', async (_name, opts, reason) => {
    const { service, records } = setup(opts as any);
    const out = await service.syncLearnerTest('u1', 't1');
    expect(out.status).toBe('skipped');
    expect((out as any).reason).toMatch(reason);
    expect(records.upsertCustomObject).not.toHaveBeenCalled();
  });

  it('a missing parent marks the assignment as waiting and rethrows for a retry', async () => {
    const { service, records } = setup({ parentMissing: true });
    await expect(service.syncLearnerTest('u1', 't1')).rejects.toBeInstanceOf(ParentMissingError);
    expect(records.markWaiting).toHaveBeenCalledWith(
      'alp_assignment',
      'u1:c1:t1',
      'u1',
      { cohortId: 'c1', testId: 't1' },
      expect.stringMatching(/waiting for parent/),
    );
    expect(records.upsertCustomObject).not.toHaveBeenCalled();
  });

  it('passes force through for admin resyncs', async () => {
    const { service, records } = setup();
    await service.syncLearnerTest('u1', 't1', { force: true });
    expect(records.upsertCustomObject.mock.calls.every((c) => c[0].force === true)).toBe(true);
  });
});
