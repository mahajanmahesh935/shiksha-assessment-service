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
      testConfig({ LMS_SERVICE_URL: 'http://lms/', ...env }),
      cache as any,
    );

  beforeEach(() => {
    get = jest.spyOn(axios, 'get');
    cache = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue(undefined) };
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('calls the LMS endpoint with tenant headers, then caches for an hour', async () => {
    get.mockResolvedValue({ data: { result: { cohortId: 'c1', moduleId: 'm3', moduleTitle: 'Week 3' } } });
    const p = provider();
    const ctx = await p.getContext('t1', 'ten', 'org');
    expect(ctx).toEqual({ cohortId: 'c1', moduleId: 'm3', moduleTitle: 'Week 3', isFinalAssessment: false });
    expect(get).toHaveBeenCalledWith('http://lms/lessons/test/t1/context', {
      headers: { tenantid: 'ten', organisationid: 'org' },
      timeout: 15000,
    });
    expect(cache.set).toHaveBeenCalledWith('devrev-sync:test-context:t1', { context: ctx }, 3600);

    await p.getContext('t1', 'ten', 'org');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('uses the shared cache before the LMS', async () => {
    cache.get.mockResolvedValue({ context: { cohortId: 'c9', moduleId: null, moduleTitle: null, isFinalAssessment: false } });
    expect((await provider().getContext('t1', 'ten', 'org'))?.cohortId).toBe('c9');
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

  it('without LMS_SERVICE_URL there is no context', async () => {
    expect(await provider({ LMS_SERVICE_URL: '' }).getContext('t1', 'ten', 'org')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('parseContext rejects bodies without a cohortId and ignores blank module fields', () => {
    expect(parseContext({ moduleTitle: 'Week 2' })).toBeNull();
    expect(parseContext({ cohortId: 'c', moduleId: '', moduleTitle: '  ', isFinalAssessment: true })).toEqual({
      cohortId: 'c',
      moduleId: null,
      moduleTitle: null,
      isFinalAssessment: true,
    });
  });
});
