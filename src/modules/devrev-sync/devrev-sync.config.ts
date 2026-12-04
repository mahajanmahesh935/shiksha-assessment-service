import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const DEFAULT_DEVREV_SYNC_BASE_URL = 'https://api.devrev.ai';

/** What the LMS context endpoint would return, for DEVREV_SYNC_TEST_CONTEXT_MAP. */
export interface TestContextOverride {
  cohortId: string;
  week?: number | null;
  moduleTitle?: string | null;
  isFinalAssessment?: boolean;
}

/**
 * Every DevRev sync setting, read once from the environment. See README.md
 * in this folder.
 *
 * Names follow the user and LMS services where they mean the same thing.
 * Two differ on purpose: in this service DEVREV_BASE_URL (the /internal API)
 * and DEVREV_API_TOKEN (the bootstrap token for renewal) already belong to
 * the AI feedback agent, so the sync reads DEVREV_SYNC_BASE_URL and
 * DEVREV_SYNC_API_TOKEN, and never falls back to the others.
 *
 * Off unless DEVREV_SYNC_ENABLED=true. Starts safe: dry-run is ON unless
 * DEVREV_SYNC_DRY_RUN=false.
 */
@Injectable()
export class DevRevSyncConfig {
  readonly enabled: boolean;
  readonly dryRun: boolean;
  /** Switch for alp_assignment and alp_assignment_response. */
  readonly syncAssignment: boolean;
  /** Create a missing Rev User, aspire_cohort or alp_enrollment with key fields only. */
  readonly createParents: boolean;

  readonly baseUrl: string;
  readonly token: string;

  readonly concurrency: number;
  readonly ratePerSecond: number;
  readonly maxAttempts: number;
  readonly requestTimeoutMs: number;

  /** Delay that collapses bursts of answer saves (drafts). */
  readonly draftDebounceMs: number;
  /** Delay after an AI review arrives or fails, so the rest of the attempt's reviews can land. */
  readonly aiReviewDelayMs: number;

  /** Cohort IDs to sync during a phased rollout. Empty = all cohorts. */
  readonly cohortAllowlist: Set<string>;

  /** Shared secret for the admin endpoints; they are refused while it is empty. */
  readonly adminKey: string;

  /** LMS base URL, for GET /internal/tests/:testId/context. */
  readonly lmsServiceUrl: string;
  /** Sent to the LMS as x-internal-token, if set. */
  readonly lmsInternalToken: string;
  readonly testContextCacheSeconds: number;
  /** testId -> context, checked before the LMS (dry runs, or before the LMS endpoint exists). */
  readonly testContextMap: Record<string, TestContextOverride>;

  /** Problems found while reading the environment; logged once at startup. */
  readonly warnings: string[] = [];

  constructor(configService: ConfigService) {
    const get = (key: string, fallback = ''): string =>
      (configService.get<string>(key) ?? fallback).toString().trim();
    const flag = (key: string, fallback: boolean): boolean => {
      const value = get(key).toLowerCase();
      return value === '' ? fallback : value === 'true';
    };
    const int = (key: string, fallback: number): number => {
      const value = Number(get(key));
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
    };
    const list = (key: string): Set<string> =>
      new Set(
        get(key)
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean),
      );

    this.enabled = flag('DEVREV_SYNC_ENABLED', false);
    this.dryRun = flag('DEVREV_SYNC_DRY_RUN', true);
    this.syncAssignment = flag('DEVREV_SYNC_ASSIGNMENT', true);
    this.createParents = flag('DEVREV_SYNC_CREATE_PARENTS', false);

    this.baseUrl = this.publicBaseUrl(get('DEVREV_SYNC_BASE_URL'));
    this.token = get('DEVREV_SYNC_API_TOKEN');

    this.concurrency = int('DEVREV_SYNC_CONCURRENCY', 2);
    this.ratePerSecond = int('DEVREV_SYNC_RATE_PER_SEC', 5);
    this.maxAttempts = int('DEVREV_SYNC_MAX_ATTEMPTS', 5);
    this.requestTimeoutMs = int('DEVREV_SYNC_TIMEOUT_MS', 15000);
    this.draftDebounceMs = int('DEVREV_SYNC_DRAFT_DEBOUNCE_MS', 60000);
    this.aiReviewDelayMs = int('DEVREV_SYNC_AI_REVIEW_DELAY_MS', 30000);

    this.cohortAllowlist = list('DEVREV_SYNC_COHORT_ALLOWLIST');
    this.adminKey = get('DEVREV_SYNC_ADMIN_KEY');

    this.lmsServiceUrl = get('LMS_SERVICE_URL').replace(/\/+$/, '');
    this.lmsInternalToken = get('LMS_INTERNAL_TOKEN');
    this.testContextCacheSeconds = int('DEVREV_SYNC_TEST_CONTEXT_CACHE_SECONDS', 3600);
    this.testContextMap = this.parseTestContextMap(get('DEVREV_SYNC_TEST_CONTEXT_MAP'));

    if (this.enabled && !this.dryRun && this.cohortAllowlist.size === 0) {
      this.warnings.push(
        'DEVREV_SYNC_COHORT_ALLOWLIST is empty: every cohort will be written to DevRev',
      );
    }
  }

  /**
   * True when the worker can run: enabled, the assignment switch on, a valid
   * base URL, and either dry-run or a token.
   */
  get canRun(): boolean {
    return (
      this.enabled &&
      this.syncAssignment &&
      this.baseUrl !== '' &&
      (this.dryRun || this.token.length > 0)
    );
  }

  isCohortAllowed(cohortId: string): boolean {
    return this.cohortAllowlist.size === 0 || this.cohortAllowlist.has(cohortId);
  }

  /**
   * The public API only. A URL ending in /internal (the AI agent's API) is
   * refused, which leaves the sync unable to run, rather than silently fixed.
   */
  private publicBaseUrl(raw: string): string {
    const url = (raw || DEFAULT_DEVREV_SYNC_BASE_URL).replace(/\/+$/, '');
    if (/\/internal$/i.test(url)) {
      this.warnings.push(
        'DEVREV_SYNC_BASE_URL points at the /internal API; the sync needs the public API (https://api.devrev.ai) and stays off',
      );
      return '';
    }
    return url;
  }

  /** DEVREV_SYNC_TEST_CONTEXT_MAP, e.g. {"<testId>": {"cohortId": "<uuid>", "week": 2}}. */
  private parseTestContextMap(raw: string): Record<string, TestContextOverride> {
    if (!raw) return {};
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.warnings.push('DEVREV_SYNC_TEST_CONTEXT_MAP is not a JSON object; ignored');
      return {};
    }
    const map: Record<string, TestContextOverride> = {};
    for (const [testId, value] of Object.entries<any>(parsed)) {
      if (value && typeof value === 'object' && typeof value.cohortId === 'string' && value.cohortId.trim()) {
        map[testId] = {
          cohortId: value.cohortId.trim(),
          week: Number.isInteger(value.week) ? value.week : null,
          moduleTitle: typeof value.moduleTitle === 'string' ? value.moduleTitle : null,
          isFinalAssessment: value.isFinalAssessment === true,
        };
      } else {
        this.warnings.push(`DEVREV_SYNC_TEST_CONTEXT_MAP: "${testId}" has no cohortId; ignored`);
      }
    }
    return map;
  }
}
