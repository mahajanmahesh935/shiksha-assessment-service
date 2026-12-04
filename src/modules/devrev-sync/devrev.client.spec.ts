import { Logger } from '@nestjs/common';
import axios from 'axios';
import {
  DEFAULT_RATE_LIMIT_WAIT_MS,
  DevRevApiError,
  DevRevClient,
  firstArray,
  idOf,
  redactForLog,
} from './devrev.client';
import { DevRevSyncConfig } from './devrev-sync.config';
import { TEST_TOKEN as TOKEN, testConfig } from './devrev-sync.testing';

function httpError(status: number, data: any = {}, headers: Record<string, string> = {}) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data, headers },
  });
}

describe('DevRevSyncConfig', () => {
  it('is off by default, and dry-run is on by default', () => {
    const c = new DevRevSyncConfig({ get: () => undefined } as any);
    expect(c.enabled).toBe(false);
    expect(c.dryRun).toBe(true);
    expect(c.canRun).toBe(false);
  });

  it('uses the public API and its own token, never the AI agent settings', () => {
    const c = testConfig({
      DEVREV_SYNC_API_TOKEN: '',
      DEVREV_BASE_URL: 'https://api.devrev.ai/internal',
      DEVREV_API_TOKEN: 'ai-agent-bootstrap-token',
    });
    expect(c.baseUrl).toBe('https://api.devrev.ai');
    expect(c.token).toBe('');
    expect(c.canRun).toBe(false);
  });

  it('refuses an /internal sync base URL', () => {
    const c = testConfig({ DEVREV_SYNC_BASE_URL: 'https://api.devrev.ai/internal/' });
    expect(c.baseUrl).toBe('');
    expect(c.canRun).toBe(false);
    expect(c.warnings.join()).toMatch(/internal/);
  });

  it('needs the assignment switch', () => {
    expect(testConfig({ DEVREV_SYNC_ASSIGNMENT: 'false' }).canRun).toBe(false);
    expect(testConfig().canRun).toBe(true);
  });

  it('reads the cohort allowlist and the test context map', () => {
    const c = testConfig({
      DEVREV_SYNC_COHORT_ALLOWLIST: 'c1, c2',
      DEVREV_SYNC_TEST_CONTEXT_MAP: JSON.stringify({ t1: { cohortId: 'c1', week: 2 }, t2: {} }),
    });
    expect(c.isCohortAllowed('c1')).toBe(true);
    expect(c.isCohortAllowed('c3')).toBe(false);
    expect(c.testContextMap.t1).toEqual({ cohortId: 'c1', week: 2, moduleTitle: null, isFinalAssessment: false });
    expect(c.testContextMap.t2).toBeUndefined();
    expect(c.warnings.join()).toMatch(/t2/);
  });
});

describe('DevRevClient', () => {
  let post: jest.SpyInstance;
  let client: DevRevClient;
  let sleeps: number[];
  let logged: string[];

  beforeEach(() => {
    post = jest.spyOn(axios, 'post');
    client = new DevRevClient(testConfig());
    sleeps = [];
    jest.spyOn(client as any, 'sleep').mockImplementation(async (ms: any) => {
      sleeps.push(ms);
    });
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((message: any) => {
        logged.push(String(message));
      });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  it('posts to the public API with the sync token and never logs the token or the body', async () => {
    post.mockResolvedValue({ status: 200, data: { custom_object: { id: 'don:1' } }, headers: {} });
    const result = await client.post('custom-objects.create', {
      leaf_type: 'alp_assignment',
      custom_fields: { tnt__answer: 'my private answer' },
    });
    expect(result).toEqual({ custom_object: { id: 'don:1' } });
    const [url, , options] = post.mock.calls[0];
    expect(url).toBe('https://api.devrev.ai/custom-objects.create');
    expect(options.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const all = logged.join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('my private answer');
  });

  it('retries 5xx twice with backoff, then throws a retryable error', async () => {
    post.mockRejectedValue(httpError(503));
    const error = await client.post('custom-objects.update', {}).catch((e) => e);
    expect(error).toBeInstanceOf(DevRevApiError);
    expect(error.retryable).toBe(true);
    expect(post).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([2000, 4000]);
  });

  it('throws a 429 at once with Retry-After, without retrying in place', async () => {
    post.mockRejectedValue(httpError(429, {}, { 'retry-after': '7' }));
    const error = await client.post('custom-objects.update', {}).catch((e) => e);
    expect(error.isRateLimited).toBe(true);
    expect(error.retryAfterMs).toBe(7000);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('defaults a 429 without Retry-After to 30 s', async () => {
    post.mockRejectedValue(httpError(429));
    const error = await client.post('x.update', {}).catch((e) => e);
    expect(error.retryAfterMs).toBe(DEFAULT_RATE_LIMIT_WAIT_MS);
  });

  it.each([
    ['field_not_in_schema', { type: 'bad_request', message: 'field_not_in_schema: tnt__foo' }],
    ['invalid_enum_value', { type: 'bad_request', message: 'value is not an allowed value' }],
    ['unexpected_id_type', { type: 'bad_request', message: 'unexpected_id_type for tnt__rev_user' }],
    ['tenant_fragment_not_found', { type: 'not_found', message: 'No tenant fragment found' }],
  ])('fails fast on %s, even on a 5xx', async (schemaError, data) => {
    post.mockRejectedValue(httpError(500, data));
    const error = await client.post('custom-objects.update', {}).catch((e) => e);
    expect(error.schemaError).toBe(schemaError);
    expect(error.retryable).toBe(false);
    expect(error.isNotFound).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("never keeps DevRev's own message, which can echo the answer sent", async () => {
    post.mockRejectedValue(
      httpError(400, { type: 'bad_request', message: 'invalid value "my private answer" for tnt__answer' }),
    );
    const error = await client.post('custom-objects.update', {}).catch((e) => e);
    expect(error.message).toBe('custom-objects.update 400: bad_request (field tnt__answer)');
    expect(JSON.stringify(error)).not.toContain('my private answer');
    expect(logged.join('\n')).not.toContain('my private answer');
  });

  it('does not retry other 4xx', async () => {
    post.mockRejectedValue(httpError(403, { type: 'forbidden' }));
    const error = await client.post('x.update', {}).catch((e) => e);
    expect(error.retryable).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('retries network errors', async () => {
    post
      .mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
      .mockResolvedValueOnce({ status: 200, data: { id: 'don:2' }, headers: {} });
    expect(await client.post('x.get', {})).toEqual({ id: 'don:2' });
  });

  it('in dry-run, calls nothing and logs the body with answers and feedback redacted', async () => {
    const dry = new DevRevClient(testConfig({ DEVREV_SYNC_DRY_RUN: 'true' }));
    const created = await dry.post('custom-objects.create', {
      leaf_type: 'alp_assignment_response',
      custom_fields: {
        tnt__answer: 'my private answer',
        tnt__ai_feedback: 'feedback text',
        tnt__question_number: 3,
      },
    });
    expect(post).not.toHaveBeenCalled();
    expect(idOf(created)).toMatch(/^don:dry-run:/);
    expect(firstArray(await dry.post('custom-objects.list', {}))).toEqual([]);
    const all = logged.join('\n');
    expect(all).toContain('[dry-run] POST /custom-objects.create');
    expect(all).toContain('"tnt__question_number":3');
    expect(all).toContain('<redacted 17 chars>');
    expect(all).not.toContain('my private answer');
    expect(all).not.toContain('feedback text');
  });

  it('redactForLog leaves keys and empty values alone', () => {
    expect(redactForLog({ tnt__answer: '', nested: [{ tnt__ai_feedback: 'x' }], id: 'don:1' })).toEqual({
      tnt__answer: '',
      nested: [{ tnt__ai_feedback: '<redacted 1 chars>' }],
      id: 'don:1',
    });
  });
});
