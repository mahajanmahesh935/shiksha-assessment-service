import { Logger } from '@nestjs/common';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { DevRevApiError } from './devrev.client';
import { DevRevSyncQueue, LEARNER_TEST_JOB } from './devrev-sync.queue';
import { ParentMissingError } from './devrev-record.service';
import { DevRevLeafType } from './entities/devrev-sync.entity';
import { testConfig } from './devrev-sync.testing';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(opts: { running?: boolean; flag?: boolean | null; addFails?: boolean } = {}) {
  const loader = {
    testSyncFlag: jest.fn().mockResolvedValue(opts.flag === undefined ? true : opts.flag),
    attemptOwner: jest.fn().mockResolvedValue({ userId: 'u1', testId: 't1' }),
    userIdsWithAttempts: jest.fn().mockResolvedValue(['u1', 'u2', 'u1']),
  };
  const sync = { syncLearnerTest: jest.fn() };
  const records = { countSynced: jest.fn().mockResolvedValue(3) };
  const queue = new DevRevSyncQueue(testConfig(), {} as any, sync as any, loader as any, records as any);
  const bull = {
    add: jest.fn(async () => {
      if (opts.addFails) throw new Error('Redis connection lost');
      return { id: '1' };
    }),
    addBulk: jest.fn(async () => []),
  };
  if (opts.running !== false) (queue as any).queue = bull;
  return { queue, bull, loader, sync, records };
}

const dedup = { id: 'asmt:u1:t1', replace: true, keepLastIfActive: true };

describe('DevRevSyncQueue hooks', () => {
  let errors: string[];
  beforeEach(() => {
    errors = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation((m: any) => void errors.push(String(m)));
    for (const level of ['log', 'warn', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('queues one job per learner per test, with the delay for each trigger', async () => {
    const { queue, bull } = setup();
    queue.answerSaved('u1', 't1', true);
    queue.attemptSubmitted('u1', 't1', true);
    queue.reviewerScored('u1', 't1', true);
    queue.aiReviewFinished('a1', 'received');
    await flush();
    await flush();
    expect(bull.add.mock.calls).toEqual([
      [LEARNER_TEST_JOB, { userId: 'u1', testId: 't1' }, { delay: 60000, deduplication: dedup }],
      [LEARNER_TEST_JOB, { userId: 'u1', testId: 't1' }, { delay: 0, deduplication: dedup }],
      [LEARNER_TEST_JOB, { userId: 'u1', testId: 't1' }, { delay: 0, deduplication: dedup }],
      [LEARNER_TEST_JOB, { userId: 'u1', testId: 't1' }, { delay: 30000, deduplication: dedup }],
    ]);
  });

  it('does not queue unflagged tests, whether the caller knows the flag or not', async () => {
    const known = setup();
    known.queue.answerSaved('u1', 't1', false);
    expect(known.loader.testSyncFlag).not.toHaveBeenCalled();

    const looked = setup({ flag: false });
    looked.queue.attemptSubmitted('u1', 't1');
    await flush();
    expect(looked.loader.testSyncFlag).toHaveBeenCalledWith('t1');
    expect(looked.bull.add).not.toHaveBeenCalled();
    expect(known.bull.add).not.toHaveBeenCalled();
  });

  it('never throws into the request, even when Redis or the database fails', async () => {
    const redisDown = setup({ addFails: true });
    expect(() => redisDown.queue.attemptSubmitted('u1', 't1', true)).not.toThrow();
    const dbDown = setup();
    dbDown.loader.testSyncFlag.mockRejectedValue(new Error('db down'));
    dbDown.loader.attemptOwner.mockRejectedValue(new Error('db down'));
    expect(() => dbDown.queue.answerSaved('u1', 't1')).not.toThrow();
    expect(() => dbDown.queue.aiReviewFinished('a1', 'failed')).not.toThrow();
    dbDown.loader.testSyncFlag.mockImplementation(() => {
      throw new Error('sync throw');
    });
    expect(() => dbDown.queue.answerSaved('u1', 't1')).not.toThrow();
    await flush();
    expect(errors.join('\n')).toMatch(/could not queue asmt:u1:t1 \(attempt-submitted\): Redis connection lost/);
    expect(errors.join('\n')).toMatch(/db down/);
  });

  it('does nothing at all while the sync is off', async () => {
    const { queue, loader } = setup({ running: false });
    queue.answerSaved('u1', 't1');
    queue.aiReviewFinished('a1', 'received');
    queue.flagChanged('t1', { what: 'test flag', nowOn: true });
    await flush();
    expect(loader.testSyncFlag).not.toHaveBeenCalled();
    expect(loader.attemptOwner).not.toHaveBeenCalled();
    expect(loader.userIdsWithAttempts).not.toHaveBeenCalled();
  });

  it('a flag change queues every learner with an attempt once, now', async () => {
    const { queue, bull, records } = setup();
    const warnings: string[] = [];
    (Logger.prototype.warn as jest.Mock).mockImplementation((m: any) => void warnings.push(String(m)));
    queue.flagChanged('t1', { what: 'question q2 flag', nowOn: false, questionId: 'q2' });
    await flush();
    await flush();
    expect(records.countSynced).toHaveBeenCalledWith('t1', 'q2');
    expect(warnings.join()).toMatch(/3 record\(s\) already in DevRev stay there/);
    const jobs = (bull.addBulk.mock.calls[0] as any)[0];
    expect(jobs.map((j: any) => j.data)).toEqual([
      { userId: 'u1', testId: 't1' },
      { userId: 'u2', testId: 't1' },
    ]);
    expect(jobs[0].opts).toEqual({ deduplication: dedup });
  });
});

describe('DevRevSyncQueue worker', () => {
  beforeEach(() => {
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });
  afterEach(() => jest.restoreAllMocks());

  const job = () => ({ data: { userId: 'u1', testId: 't1' }, moveToDelayed: jest.fn() }) as any;

  it('a 429 waits out Retry-After without using up an attempt', async () => {
    const { queue, sync } = setup();
    sync.syncLearnerTest.mockRejectedValue(new DevRevApiError('x 429', 'x', 429, true, 7000, null));
    const j = job();
    const before = Date.now();
    await expect(queue.process(j, 'token')).rejects.toBeInstanceOf(DelayedError);
    const [until, token] = j.moveToDelayed.mock.calls[0];
    expect(token).toBe('token');
    expect(until).toBeGreaterThanOrEqual(before + 7000);
  });

  it('schema errors fail at once', async () => {
    const { queue, sync } = setup();
    sync.syncLearnerTest.mockRejectedValue(
      new DevRevApiError('x 400: field_not_in_schema', 'x', 400, false, null, null, 'field_not_in_schema'),
    );
    await expect(queue.process(job(), 'token')).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('5xx, a missing parent and database errors are retried with backoff', async () => {
    const { queue, sync } = setup();
    for (const error of [
      new DevRevApiError('x 503', 'x', 503, true, null, null),
      new ParentMissingError(DevRevLeafType.REV_USER, 'u1'),
      new Error('connection terminated'),
    ]) {
      sync.syncLearnerTest.mockRejectedValueOnce(error);
      await expect(queue.process(job(), 'token')).rejects.toBe(error);
    }
  });
});
