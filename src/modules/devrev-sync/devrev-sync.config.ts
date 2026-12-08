import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const DEFAULT_DEVREV_SYNC_BASE_URL = 'https://api.devrev.ai';

/**
 * Every DevRev sync setting, read once from the environment. See README.md
 * in this folder.
 *
 * Names are the same as in the user and LMS services. DEVREV_BASE_URL and
 * DEVREV_API_TOKEN are shared with the AI feedback agent here: the sync uses
 * the same token, and DEVREV_BASE_URL without its /internal suffix (the
 * agent's API), since the custom-object endpoints are on the public API.
 *
 * Off unless DEVREV_SYNC_ENABLED=true. Starts safe: dry-run is ON unless
 * DEVREV_SYNC_DRY_RUN=false.
 */
@Injectable()
export class DevRevSyncConfig {
  readonly enabled: boolean;
  readonly dryRun: boolean;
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

  /** LMS base URL (LMS_SERVICE_URL), for GET /lessons/test/:testId/context. */
  readonly lmsServiceUrl: string;
  readonly testContextCacheSeconds: number;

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

    this.enabled = flag('DEVREV_SYNC_ENABLED', false);
    this.dryRun = flag('DEVREV_SYNC_DRY_RUN', true);
    this.createParents = flag('DEVREV_SYNC_CREATE_PARENTS', false);

    this.baseUrl = publicBaseUrl(get('DEVREV_BASE_URL'));
    this.token = get('DEVREV_API_TOKEN') || get('DEVREV_TOKEN');

    this.concurrency = int('DEVREV_SYNC_CONCURRENCY', 2);
    this.ratePerSecond = int('DEVREV_SYNC_RATE_PER_SEC', 5);
    this.maxAttempts = int('DEVREV_SYNC_MAX_ATTEMPTS', 5);
    this.requestTimeoutMs = int('DEVREV_SYNC_TIMEOUT_MS', 15000);
    this.draftDebounceMs = int('DEVREV_SYNC_DEBOUNCE_MS', 60000);
    this.aiReviewDelayMs = int('DEVREV_SYNC_AI_REVIEW_DELAY_MS', 30000);

    this.lmsServiceUrl = get('LMS_SERVICE_URL').replace(/\/+$/, '');
    this.testContextCacheSeconds = int('DEVREV_SYNC_TEST_CONTEXT_CACHE_SECONDS', 3600);
  }

  /**
   * True when the worker can run: enabled, a valid base URL, and either
   * dry-run or a token.
   */
  get canRun(): boolean {
    return (
      this.enabled &&
      this.baseUrl !== '' &&
      (this.dryRun || this.token.length > 0)
    );
  }
}

/**
 * The public API base for DEVREV_BASE_URL: trailing slashes and a trailing
 * /internal (the AI agent's API in this service) are dropped.
 */
export function publicBaseUrl(raw: string): string {
  return (raw || DEFAULT_DEVREV_SYNC_BASE_URL)
    .replace(/\/+$/, '')
    .replace(/\/internal$/i, '')
    .replace(/\/+$/, '');
}
