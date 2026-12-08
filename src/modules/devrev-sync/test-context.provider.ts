import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { CacheService } from '../cache/cache.service';
import { DevRevSyncConfig } from './devrev-sync.config';

/**
 * Where a test sits in the programme. The assessment service has no cohort of
 * its own: each cohort's course has its own copy of the test, and the LMS
 * knows which cohort and module (shown to learners as the week/unit) that
 * copy belongs to.
 */
export interface TestContext {
  /** course.params.cohortId of the course the test's lesson is in. */
  cohortId: string;
  /** The module (week/unit) the test's lesson is in: sent as module_id / module_title. */
  moduleId: string | null;
  moduleTitle: string | null;
  /** The cohort's final assessment: never synced as an assignment. */
  isFinalAssessment: boolean;
}

/** The LMS could not be reached or answered with an error; worth retrying. */
export class TestContextUnavailableError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'TestContextUnavailableError';
  }
}

/**
 * Gives a test's cohort context. null means the test isn't in any cohort's
 * course (or the LMS doesn't know it): nothing to sync.
 */
export abstract class TestContextProvider {
  abstract getContext(
    testId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<TestContext | null>;
}

const NOT_FOUND_CACHE_SECONDS = 300;
const cacheKey = (testId: string) => `devrev-sync:test-context:${testId}`;
type Cached = { context: TestContext | null; expiresAt: number };

/**
 * TestContextProvider backed by the LMS:
 * GET {LMS_SERVICE_URL}/lessons/test/:testId/context, with the tenant and
 * organisation headers.
 *
 * Checked in order: an in-process cache, the shared Redis cache, then the
 * LMS. Found contexts are cached for an hour, "not found" for 5 minutes.
 */
@Injectable()
export class LmsTestContextProvider extends TestContextProvider {
  private readonly logger = new Logger('DevRevSync');
  private readonly local = new Map<string, Cached>();

  constructor(
    private readonly config: DevRevSyncConfig,
    private readonly cache: CacheService,
  ) {
    super();
  }

  async getContext(
    testId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<TestContext | null> {
    const now = Date.now();
    const local = this.local.get(testId);
    if (local && local.expiresAt > now) return local.context;

    const shared = await this.cache.get<{ context: TestContext | null }>(cacheKey(testId));
    if (shared) {
      this.remember(testId, shared.context, false);
      return shared.context;
    }

    const context = await this.fetch(testId, tenantId, organisationId);
    this.remember(testId, context, true);
    return context;
  }

  private remember(testId: string, context: TestContext | null, share: boolean): void {
    const seconds = context ? this.config.testContextCacheSeconds : NOT_FOUND_CACHE_SECONDS;
    this.local.set(testId, { context, expiresAt: Date.now() + seconds * 1000 });
    if (share) void this.cache.set(cacheKey(testId), { context }, seconds);
  }

  private async fetch(
    testId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<TestContext | null> {
    if (!this.config.lmsServiceUrl) {
      this.logger.warn(
        `test ${testId}: LMS_SERVICE_URL is not set; no cohort context`,
      );
      return null;
    }
    try {
      const response = await axios.get(
        `${this.config.lmsServiceUrl}/lessons/test/${encodeURIComponent(testId)}/context`,
        {
          headers: {
            tenantid: tenantId,
            organisationid: organisationId,
          },
          timeout: this.config.requestTimeoutMs,
        },
      );
      return parseContext(response.data);
    } catch (error: any) {
      const status = error?.response?.status;
      if (status === 404) return null;
      throw new TestContextUnavailableError(
        `LMS test context for ${testId} failed: ${status ?? error?.code ?? 'network error'}`,
      );
    }
  }
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** Accepts the context itself or the LMS's usual { result: ... } envelope. */
export function parseContext(body: any): TestContext | null {
  const data = body?.result ?? body;
  if (!data || typeof data.cohortId !== 'string' || !data.cohortId) return null;
  return {
    cohortId: data.cohortId,
    moduleId: text(data.moduleId),
    moduleTitle: text(data.moduleTitle),
    isFinalAssessment: data.isFinalAssessment === true,
  };
}

/** For tests: a fixed map of contexts. */
export class StubTestContextProvider extends TestContextProvider {
  readonly calls: string[] = [];
  constructor(private readonly contexts: Record<string, TestContext | null> = {}) {
    super();
  }
  async getContext(testId: string): Promise<TestContext | null> {
    this.calls.push(testId);
    return this.contexts[testId] ?? null;
  }
}
