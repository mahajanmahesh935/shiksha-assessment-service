import { Logger } from '@nestjs/common';
import { DevRevApiError } from './devrev.client';
import { DevRevRecordService, ParentMissingError } from './devrev-record.service';
import { DevRevLeafType, DevRevSync, DevRevSyncStatus } from './entities/devrev-sync.entity';
import { memoryRepo, testConfig } from './devrev-sync.testing';

const apiError = (status: number, opts: Partial<{ retryable: boolean; retryAfterMs: number; schemaError: string }> = {}) =>
  new DevRevApiError(
    `x ${status}`,
    'x',
    status,
    opts.retryable ?? (status === 429 || status >= 500),
    opts.retryAfterMs ?? null,
    null,
    opts.schemaError ?? null,
  );

const upsert = {
  leafType: DevRevLeafType.ALP_ASSIGNMENT,
  uniqueKey: 'ASGN:u:c:t',
  externalId: 'u:c:t',
  title: 'Weekly Synthesis · u',
  fields: { external_id: 'u:c:t', questions_answered: 2, ignored: undefined },
  userId: 'u',
  cohortId: 'c',
  testId: 't',
};

describe('DevRevRecordService', () => {
  let repo: ReturnType<typeof memoryRepo>;
  let client: { post: jest.Mock };

  const service = (env: Record<string, string> = {}) =>
    new DevRevRecordService(client as any, testConfig(env), repo as any);

  beforeEach(() => {
    repo = memoryRepo();
    client = { post: jest.fn() };
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('creates a record that does not exist, with tnt__ fields and its unique_key', async () => {
    client.post.mockImplementation(async (endpoint: string) =>
      endpoint === 'custom-objects.list' ? { result: [] } : { custom_object: { id: 'don:a1' } },
    );
    const out = await service().upsertCustomObject(upsert);
    expect(out.devrevId).toBe('don:a1');
    const create = client.post.mock.calls.find(([e]) => e === 'custom-objects.create')![1];
    expect(create).toEqual({
      leaf_type: 'alp_assignment',
      unique_key: 'ASGN:u:c:t',
      title: 'Weekly Synthesis · u',
      custom_schema_spec: { tenant_fragment: true },
      custom_fields: { tnt__external_id: 'u:c:t', tnt__questions_answered: 2 },
    });
    expect(repo.rows[0]).toMatchObject({ devrevId: 'don:a1', status: DevRevSyncStatus.SYNCED, testId: 't' });
  });

  it('skips an unchanged payload, and updates a changed one by ID without a title', async () => {
    client.post.mockImplementation(async (endpoint: string) =>
      endpoint === 'custom-objects.list' ? { result: [] } : { id: 'don:a1' },
    );
    const svc = service();
    await svc.upsertCustomObject(upsert);
    client.post.mockClear();

    const again = await svc.upsertCustomObject(upsert);
    expect(again.unchanged).toBe(true);
    expect(client.post).not.toHaveBeenCalled();

    await svc.upsertCustomObject({ ...upsert, fields: { ...upsert.fields, questions_answered: 3 } });
    expect(client.post.mock.calls.map(([e]) => e)).toEqual(['custom-objects.update']);
    expect(client.post.mock.calls[0][1]).not.toHaveProperty('title');
  });

  it('force re-sends an unchanged payload', async () => {
    client.post.mockResolvedValue({ id: 'don:a1' });
    repo.rows.push({
      leafType: DevRevLeafType.ALP_ASSIGNMENT,
      externalId: 'u:c:t',
      devrevId: 'don:a1',
      status: DevRevSyncStatus.SYNCED,
      payloadHash: 'whatever',
    } as DevRevSync);
    const svc = service();
    await svc.upsertCustomObject(upsert);
    client.post.mockClear();
    await svc.upsertCustomObject({ ...upsert, force: true });
    expect(client.post).toHaveBeenCalledWith('custom-objects.update', expect.anything());
  });

  it('a 409 on create finds the record and updates it', async () => {
    let lists = 0;
    client.post.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'custom-objects.list') return { result: lists++ === 0 ? [] : [{ id: 'don:other' }] };
      if (endpoint === 'custom-objects.create') throw apiError(409);
      return { id: 'don:other' };
    });
    const out = await service().upsertCustomObject(upsert);
    expect(out.devrevId).toBe('don:other');
    expect(client.post.mock.calls.map(([e]) => e)).toEqual([
      'custom-objects.list',
      'custom-objects.create',
      'custom-objects.list',
      'custom-objects.update',
    ]);
  });

  it('a schema error marks the row REJECTED; a 429 marks it FAILED without using an attempt', async () => {
    client.post.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'custom-objects.list') return { result: [] };
      throw apiError(400, { schemaError: 'field_not_in_schema', retryable: false });
    });
    await expect(service().upsertCustomObject(upsert)).rejects.toBeInstanceOf(DevRevApiError);
    expect(repo.rows[0]).toMatchObject({ status: DevRevSyncStatus.REJECTED, attempts: 1 });

    repo = memoryRepo();
    client.post.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'custom-objects.list') return { result: [] };
      throw apiError(429, { retryAfterMs: 5000 });
    });
    await expect(service().upsertCustomObject(upsert)).rejects.toBeInstanceOf(DevRevApiError);
    expect(repo.rows[0]).toMatchObject({ status: DevRevSyncStatus.FAILED, attempts: 0 });
  });

  describe('parents', () => {
    it('finds the Rev User by external_ref and remembers it', async () => {
      client.post.mockResolvedValue({ rev_users: [{ id: 'don:revu' }] });
      const svc = service();
      expect(await svc.resolveRevUser('u')).toBe('don:revu');
      expect(client.post).toHaveBeenCalledWith('rev-users.list', { external_ref: ['u'] });
      client.post.mockClear();
      expect(await svc.resolveRevUser('u')).toBe('don:revu');
      expect(client.post).not.toHaveBeenCalled();
    });

    it('a missing parent waits unless DEVREV_SYNC_CREATE_PARENTS is on', async () => {
      client.post.mockResolvedValue({ result: [] });
      await expect(service().resolveCohort('c')).rejects.toBeInstanceOf(ParentMissingError);
      await expect(service().resolveRevUser('u')).rejects.toBeInstanceOf(ParentMissingError);
    });

    it('creates an alp_enrollment stub with key fields only', async () => {
      client.post.mockImplementation(async (endpoint: string) =>
        endpoint === 'custom-objects.list' ? { result: [] } : { custom_object: { id: 'don:enr' } },
      );
      const id = await service({ DEVREV_SYNC_CREATE_PARENTS: 'true' }).resolveEnrollment(
        'u',
        'c',
        'don:revu',
        'don:coh',
      );
      expect(id).toBe('don:enr');
      const create = client.post.mock.calls.find(([e]) => e === 'custom-objects.create')![1];
      expect(create).toMatchObject({
        leaf_type: 'alp_enrollment',
        unique_key: 'ALPE:u:c',
        custom_fields: {
          tnt__external_id: 'u:c',
          tnt__aspire_user_id: 'u',
          tnt__rev_user: 'don:revu',
          tnt__aspire_cohort: 'don:coh',
        },
      });
    });

    it('in dry-run, returns placeholders and stores nothing', async () => {
      client.post.mockResolvedValue({ result: [] });
      const svc = service({ DEVREV_SYNC_DRY_RUN: 'true' });
      expect(await svc.resolveCohort('c')).toBe('don:dry-run:aspire_cohort:c');
      expect(await svc.resolveRevUser('u')).toBe('don:dry-run:rev_user:u');
      expect(repo.rows).toHaveLength(0);
    });
  });
});
