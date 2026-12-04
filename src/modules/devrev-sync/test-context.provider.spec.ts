import { Logger } from '@nestjs/common';
import axios from 'axios';
import {
  LmsTestContextProvider,
  TestContextUnavailableError,
  parseContext,
} from './test-context.provider';
import { testConfig } from './devrev-sync.testing';

describe('LmsTestContextProvider', () => {
  let get: jest.SpyInstance;
  let cache: { get: jest.Mock; set: jest.Mock };

  const provider = (env: Record<string, string> = {}) =>
    new LmsTestContextProvider(
      testConfig({ LMS_SERVICE_URL: 'http://lms/', LMS_INTERNAL_TOKEN: 'lms-secret', ...env }),
      cache as any,
    );

  beforeEach(() => {
    get = jest.spyOn(axios, 'get');
    cache = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue(undefined) };
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('calls the LMS endpoint with tenant headers and the internal token, then caches for an hour', async () => {
    get.mockResolvedValue({ data: { result: { cohortId: 'c1', week: 3, moduleTitle: 'M3' } } });
    const p = provider();
    const ctx = await p.getContext('t1', 'ten', 'org');
    expect(ctx).toEqual({ cohortId: 'c1', week: 3, moduleTitle: 'M3', isFinalAssessment: false });
    expect(get).toHaveBeenCalledWith('http://lms/internal/tests/t1/context', {
      headers: { tenantid: 'ten', organisationid: 'org', 'x-internal-token': 'lms-secret' },
      timeout: 15000,
    });
    expect(cache.set).toHaveBeenCalledWith('devrev-sync:test-context:t1', { context: ctx }, 3600);

    await p.getContext('t1', 'ten', 'org');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('uses the shared cache before the LMS', async () => {
    cache.get.mockResolvedValue({ context: { cohortId: 'c9', week: 1, moduleTitle: null, isFinalAssessment: false } });
    expect((await provider().getContext('t1', 'ten', 'org'))?.cohortId).toBe('c9');
    expect(get).not.toHaveBeenCalled();
  });

  it('DEVREV_SYNC_TEST_CONTEXT_MAP wins over the LMS', async () => {
    const p = provider({
      DEVREV_SYNC_TEST_CONTEXT_MAP: JSON.stringify({ t1: { cohortId: 'override', week: 2 } }),
    });
    expect(await p.getContext('t1', 'ten', 'org')).toEqual({
      cohortId: 'override',
      week: 2,
      moduleTitle: null,
      isFinalAssessment: false,
    });
    expect(get).not.toHaveBeenCalled();
  });

  it('a 404 means no context, cached for 5 minutes', async () => {
    get.mockRejectedValue({ response: { status: 404 } });
    expect(await provider().getContext('t1', 'ten', 'org')).toBeNull();
    expect(cache.set).toHaveBeenCalledWith('devrev-sync:test-context:t1', { context: null }, 300);
  });

  it('other failures are retryable errors and are not cached', async () => {
    get.mockRejectedValue({ response: { status: 502 } });
    await expect(provider().getContext('t1', 'ten', 'org')).rejects.toBeInstanceOf(TestContextUnavailableError);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('without LMS_SERVICE_URL or an override there is no context', async () => {
    expect(await provider({ LMS_SERVICE_URL: '' }).getContext('t1', 'ten', 'org')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('parseContext rejects bodies without a cohortId and ignores a bad week', () => {
    expect(parseContext({ week: 2 })).toBeNull();
    expect(parseContext({ cohortId: 'c', week: 'x', isFinalAssessment: true })).toEqual({
      cohortId: 'c',
      week: null,
      moduleTitle: null,
      isFinalAssessment: true,
    });
  });
});
