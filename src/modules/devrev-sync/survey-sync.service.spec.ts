import { Logger } from '@nestjs/common';
import { ParentMissingError } from './devrev-record.service';
import { DevRevLeafType } from './entities/devrev-sync.entity';
import { SurveySyncService } from './survey-sync.service';
import { TestType } from '../tests/entities/test.entity';

const test = {
  testId: 't1',
  title: 'ELP Survey',
  type: TestType.PLAIN,
  syncToDevrev: true,
  contextType: 'PATHWAY',
  contextId: null,
} as any;

function setup(opts: { attempt?: any; parentMissing?: boolean } = {}) {
  const loader = {
    latestAttempt: jest
      .fn()
      .mockResolvedValue(opts.attempt === undefined ? { attemptId: 'a1', userId: 'u1', status: 'S', submittedAt: null } : opts.attempt),
    ensureQuestionNumbers: jest.fn().mockResolvedValue(undefined),
    loadQuestions: jest.fn().mockResolvedValue([
      { questionId: 'q1', number: 1, text: 'Q1', type: 'mcq', isTopLevel: true, archived: false, synced: true },
      { questionId: 'q2', number: 2, text: 'Q2', type: 'subjective', isTopLevel: true, archived: false, synced: false },
    ]),
    loadAnswers: jest.fn().mockResolvedValue([
      { questionId: 'q1', answer: '{"selectedOptionIds":["o1"]}' },
      { questionId: 'q2', answer: '{"text":"two"}' },
    ]),
    loadOptionTexts: jest.fn().mockResolvedValue(new Map([['o1', 'Yes']])),
  };
  const calls: string[] = [];
  const records = {
    resolveRevUser: jest.fn(async () => {
      calls.push('revu');
      if (opts.parentMissing) throw new ParentMissingError(DevRevLeafType.REV_USER, 'u1');
      return 'don:revu';
    }),
    resolveCohort: jest.fn(),
    markWaiting: jest.fn(),
    upsertCustomObject: jest.fn(async (input: any) => {
      calls.push(input.leafType);
      return { devrevId: input.leafType === 'elp_survey_submission' ? 'don:sub' : 'don:ans', unchanged: false };
    }),
  };
  return { service: new SurveySyncService(loader as any, records as any), loader, records, calls };
}

describe('SurveySyncService', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('resolves the Rev User only, then writes the submission, then one answer per synced answer', async () => {
    const { service, records, calls, loader } = setup();
    const out = await service.syncLearnerTest('u1', test);
    expect(out).toEqual({ status: 'synced', kind: 'survey', submissionChanged: true, answers: 1, answersChanged: 1 });
    expect(calls).toEqual(['revu', 'elp_survey_submission', 'elp_survey_answer']);
    expect(records.resolveCohort).not.toHaveBeenCalled();
    expect(loader.loadOptionTexts).toHaveBeenCalledWith(['q1']);

    const [submission, answer] = records.upsertCustomObject.mock.calls.map((c) => c[0]);
    expect(submission).toMatchObject({ uniqueKey: 'ELSB:u1:t1', testId: 't1', cohortId: null });
    expect(answer).toMatchObject({ uniqueKey: 'ELSA:u1:t1:Q1', questionId: 'q1', cohortId: null });
    expect(answer.fields).toMatchObject({ elp_survey_submission: 'don:sub', selected_options: ['Yes'] });
  });

  it('skips when there is no attempt', async () => {
    const { service, records } = setup({ attempt: null });
    expect(await service.syncLearnerTest('u1', test)).toEqual({ status: 'skipped', reason: 'no attempt' });
    expect(records.upsertCustomObject).not.toHaveBeenCalled();
  });

  it('a missing Rev User marks the submission as waiting and rethrows for a retry', async () => {
    const { service, records } = setup({ parentMissing: true });
    await expect(service.syncLearnerTest('u1', test)).rejects.toBeInstanceOf(ParentMissingError);
    expect(records.markWaiting).toHaveBeenCalledWith(
      'elp_survey_submission',
      'u1:t1',
      'u1',
      { cohortId: null, testId: 't1' },
      expect.stringMatching(/waiting for parent/),
    );
    expect(records.upsertCustomObject).not.toHaveBeenCalled();
  });
});
