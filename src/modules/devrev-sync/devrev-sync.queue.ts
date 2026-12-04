import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConnectionOptions, DelayedError, Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import { DevRevApiError } from './devrev.client';
import { DevRevSyncConfig } from './devrev-sync.config';
import { AssignmentSyncService, SyncOutcome } from './assignment-sync.service';
import { AssignmentSourceLoader } from './assignment-source.loader';
import { DevRevRecordService } from './devrev-record.service';

/** Named per service so a Redis shared with the user/LMS queues never mixes jobs. */
export const DEVREV_SYNC_QUEUE = 'devrev-sync-assessment-service';
export const LEARNER_TEST_JOB = 'learner-test';

const BASE_BACKOFF_MS = 5000;

export interface SyncJobData {
  userId: string;
  testId: string;
}

/** Why a sync was queued; only for the logs. */
export type SyncTrigger =
  | 'answer-saved'
  | 'attempt-submitted'
  | 'ai-review-received'
  | 'ai-review-failed'
  | 'reviewer-scored'
  | 'flag-changed'
  | 'admin';

export const jobKey = (userId: string, testId: string) => `asmt:${userId}:${testId}`;

/**
 * The DevRev sync queue for this service. One job per learner per test
 * (deduplication ID asmt:{userId}:{testId}), carrying only the two IDs: the
 * job re-reads the database when it runs.
 *
 * Deduplication uses BullMQ's replace + keepLastIfActive:
 * - a job still waiting out its delay is replaced by the new one, with the
 *   new delay: a draft save re-arms the 60 s debounce, a submission makes it
 *   run now;
 * - a job already queued to run now absorbs later adds (it will read their data);
 * - a change while the job is running schedules exactly one follow-up job,
 *   so it is never lost.
 *
 * Nothing connects to Redis unless the sync can run. Hooks never throw and
 * are never awaited by request handlers.
 */
@Injectable()
export class DevRevSyncQueue implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('DevRevSync');
  private queue: Queue<SyncJobData> | null = null;
  private worker: Worker<SyncJobData> | null = null;

  constructor(
    private readonly config: DevRevSyncConfig,
    private readonly configService: ConfigService,
    private readonly sync: AssignmentSyncService,
    private readonly loader: AssignmentSourceLoader,
    private readonly records: DevRevRecordService,
  ) {}

  onModuleInit(): void {
    if (!this.config.enabled) {
      this.logger.log('DevRev sync is disabled (DEVREV_SYNC_ENABLED is not true)');
      return;
    }
    this.config.warnings.forEach((warning) => this.logger.warn(warning));
    if (!this.config.canRun) {
      this.logger.error(
        'DevRev sync is enabled but cannot run: check DEVREV_SYNC_ASSIGNMENT, DEVREV_SYNC_BASE_URL and DEVREV_SYNC_API_TOKEN',
      );
      return;
    }

    const connection = this.connection();
    this.queue = new Queue<SyncJobData>(DEVREV_SYNC_QUEUE, {
      connection,
      defaultJobOptions: {
        attempts: this.config.maxAttempts,
        backoff: { type: 'devrev' },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    });
    this.queue.on('error', (error) => this.logger.error(`queue error: ${error.message}`));
    this.worker = new Worker<SyncJobData>(DEVREV_SYNC_QUEUE, (job, token) => this.process(job, token), {
      connection,
      concurrency: this.config.concurrency,
      limiter: { max: this.config.ratePerSecond, duration: 1000 },
      settings: {
        backoffStrategy: (attemptsMade: number, _type: string, error: Error) =>
          (error as any)?.retryAfterMs ?? BASE_BACKOFF_MS * 2 ** (attemptsMade - 1),
      },
    });
    this.worker.on('failed', (job, error) => {
      const final = !job || job.attemptsMade >= (job.opts.attempts ?? 1);
      this.logger[final ? 'error' : 'warn'](
        `job ${job?.data ? jobKey(job.data.userId, job.data.testId) : '?'} ${
          final ? 'failed' : `attempt ${job?.attemptsMade} failed`
        }: ${error.message}`,
      );
    });
    this.worker.on('error', (error) => this.logger.error(`worker error: ${error.message}`));

    this.logger.log(
      `DevRev sync started${this.config.dryRun ? ' in DRY-RUN mode' : ''} ` +
        `(concurrency ${this.config.concurrency}, ${this.config.ratePerSecond}/s` +
        (this.config.cohortAllowlist.size ? `, cohorts ${[...this.config.cohortAllowlist].join(',')}` : '') +
        ')',
    );
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.worker?.close(), this.queue?.close()]);
  }

  get isRunning(): boolean {
    return this.queue !== null;
  }

  // ---------- hooks (call without await; they never throw) ----------

  /** An answer was saved (draft or edit): 60 s debounce. */
  answerSaved(userId: string, testId: string, testSyncFlag?: boolean): void {
    this.hook(userId, testId, this.config.draftDebounceMs, 'answer-saved', testSyncFlag);
  }

  /** The attempt was submitted: now. */
  attemptSubmitted(userId: string, testId: string, testSyncFlag?: boolean): void {
    this.hook(userId, testId, 0, 'attempt-submitted', testSyncFlag);
  }

  /** A reviewer scored the attempt: now. */
  reviewerScored(userId: string, testId: string, testSyncFlag?: boolean): void {
    this.hook(userId, testId, 0, 'reviewer-scored', testSyncFlag);
  }

  /** An AI review arrived or failed for an answer of this attempt: 30 s. */
  aiReviewFinished(attemptId: string, outcome: 'received' | 'failed'): void {
    if (!this.queue || !attemptId) return;
    this.loader
      .attemptOwner(attemptId)
      .then((owner) => {
        if (owner) {
          this.hook(owner.userId, owner.testId, this.config.aiReviewDelayMs, `ai-review-${outcome}`);
        }
      })
      .catch((error) => this.logger.error(`could not queue attempt ${attemptId}: ${error?.message}`));
  }

  /**
   * A test or question sync flag changed: re-sync every learner with an
   * attempt on the test, now. Records already in DevRev for something now
   * excluded stay there (deletions are out of scope); that is logged.
   */
  flagChanged(testId: string, change: { what: string; nowOn: boolean; questionId?: string }): void {
    if (!this.queue || !testId) return;
    (async () => {
      if (!change.nowOn) {
        const remaining = await this.records.countSynced(testId, change.questionId);
        if (remaining > 0) {
          this.logger.warn(
            `test ${testId}: ${change.what} turned off; ${remaining} record(s) already in DevRev stay there (deletions are not synced)`,
          );
        }
      }
      const userIds = await this.loader.userIdsWithAttempts(testId);
      const queued = await this.enqueueMany(userIds.map((userId) => ({ userId, testId })));
      this.logger.log(`test ${testId}: ${change.what} turned ${change.nowOn ? 'on' : 'off'}; ${queued} learner(s) queued`);
    })().catch((error) => this.logger.error(`could not queue re-sync for test ${testId}: ${error?.message}`));
  }

  // ---------- admin ----------

  /** Queue many learner/test pairs now. Returns how many were queued. */
  async enqueueMany(pairs: SyncJobData[]): Promise<number> {
    if (!this.queue) return 0;
    const unique = [...new Map(pairs.map((p) => [jobKey(p.userId, p.testId), p])).values()];
    for (let i = 0; i < unique.length; i += 500) {
      await this.queue.addBulk(
        unique.slice(i, i + 500).map((data) => ({
          name: LEARNER_TEST_JOB,
          data,
          opts: { deduplication: this.dedup(data) },
        })),
      );
    }
    return unique.length;
  }

  async jobCounts(): Promise<Record<string, number>> {
    if (!this.queue) return {};
    return this.queue.getJobCounts('waiting', 'delayed', 'active', 'failed', 'completed');
  }

  // ---------- internals ----------

  /**
   * Queue one learner/test sync. When the caller already knows the test's
   * flag it passes it; otherwise it is read here, off the request path, so
   * unflagged tests never create jobs.
   */
  private hook(
    userId: string | null | undefined,
    testId: string | null | undefined,
    delayMs: number,
    trigger: SyncTrigger,
    testSyncFlag?: boolean,
  ): void {
    if (!this.queue || !userId || !testId || testSyncFlag === false) return;
    const fail = (error: any) =>
      this.logger.error(`could not queue ${jobKey(userId, testId)} (${trigger}): ${error?.message}`);
    try {
      const flag = testSyncFlag === true ? Promise.resolve(true) : this.loader.testSyncFlag(testId);
      flag
        .then((on) => {
          if (!on || !this.queue) return;
          return this.queue.add(
            LEARNER_TEST_JOB,
            { userId, testId },
            { delay: delayMs, deduplication: this.dedup({ userId, testId }) },
          );
        })
        .then((job) => {
          if (job) this.logger.debug(`queued ${jobKey(userId, testId)} (${trigger}, delay ${delayMs}ms)`);
        })
        .catch(fail);
    } catch (error) {
      fail(error);
    }
  }

  private dedup(data: SyncJobData) {
    return { id: jobKey(data.userId, data.testId), replace: true, keepLastIfActive: true };
  }

  /** The worker's handler; public for tests. */
  async process(job: Job<SyncJobData>, token?: string): Promise<SyncOutcome> {
    try {
      return await this.sync.syncLearnerTest(job.data.userId, job.data.testId);
    } catch (error: any) {
      if (error instanceof DevRevApiError && error.isRateLimited && token) {
        // Wait out DevRev's rate limit without using up a job attempt.
        const wait = error.retryAfterMs ?? BASE_BACKOFF_MS;
        this.logger.warn(`${jobKey(job.data.userId, job.data.testId)} rate limited by DevRev; resuming in ${wait}ms`);
        await job.moveToDelayed(Date.now() + wait, token);
        throw new DelayedError();
      }
      // DevRev says for its own errors; parent-missing, LMS-unavailable,
      // database and unexpected errors are worth another try.
      const retryable = typeof error?.retryable === 'boolean' ? error.retryable : true;
      if (!retryable) throw new UnrecoverableError(error?.message ?? 'not retryable');
      throw error;
    }
  }

  private connection(): ConnectionOptions {
    const password = this.configService.get<string>('REDIS_PASSWORD');
    const db = this.configService.get<string>('REDIS_DB');
    return {
      host: this.configService.get<string>('REDIS_HOST') || 'localhost',
      port: Number(this.configService.get<string>('REDIS_PORT') || 6379),
      ...(password ? { password } : {}),
      ...(db ? { db: Number(db) } : {}),
      // Required by bullmq for worker connections.
      maxRetriesPerRequest: null,
    };
  }
}
