import 'reflect-metadata';
import { ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { DevRevSyncAdminGuard, ADMIN_KEY_HEADER } from './devrev-sync-admin.guard';
import { DevRevBackfillDto, DevRevResyncDto, DevRevSyncController } from './devrev-sync.controller';

const uuid = '0b0e5c1a-1111-4a2b-9c3d-0123456789ab';

const contextWith = (headers: Record<string, unknown>) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as any;

describe('DevRevSyncAdminGuard', () => {
  const guard = (adminKey: string) => new DevRevSyncAdminGuard({ adminKey } as any);

  it('refuses everything while no admin key is configured', () => {
    expect(() => guard('').canActivate(contextWith({ [ADMIN_KEY_HEADER]: '' }))).toThrow(ForbiddenException);
    expect(() => guard('').canActivate(contextWith({ [ADMIN_KEY_HEADER]: 'anything' }))).toThrow(
      ForbiddenException,
    );
  });

  it('needs the header, with the right key', () => {
    const g = guard('s3cret-key');
    expect(() => g.canActivate(contextWith({}))).toThrow(UnauthorizedException);
    expect(() => g.canActivate(contextWith({ [ADMIN_KEY_HEADER]: ['s3cret-key'] }))).toThrow(UnauthorizedException);
    expect(() => g.canActivate(contextWith({ [ADMIN_KEY_HEADER]: 's3cret-ke' }))).toThrow(UnauthorizedException);
    expect(() => g.canActivate(contextWith({ [ADMIN_KEY_HEADER]: 's3cret-key-longer' }))).toThrow(
      UnauthorizedException,
    );
    expect(g.canActivate(contextWith({ [ADMIN_KEY_HEADER]: 's3cret-key' }))).toBe(true);
  });

  it('guards the whole controller', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, DevRevSyncController)).toContain(DevRevSyncAdminGuard);
  });
});

describe('DevRevSyncController', () => {
  const invalid = async (cls: any, plain: object) =>
    (await validate(plainToInstance(cls, plain) as object)).map((e) => e.property);

  it('validates the request bodies', async () => {
    expect(await invalid(DevRevResyncDto, { testId: uuid })).toEqual([]);
    expect(await invalid(DevRevResyncDto, { testId: uuid, userId: uuid })).toEqual([]);
    expect(await invalid(DevRevResyncDto, { testId: 'nope', userId: 'x' })).toEqual(['testId', 'userId']);
    expect(await invalid(DevRevBackfillDto, { testId: uuid, dryRun: true })).toEqual([]);
    expect(await invalid(DevRevBackfillDto, { dryRun: 'yes' })).toEqual(['testId', 'dryRun']);
  });

  function setup(running = true) {
    const queue = {
      isRunning: running,
      enqueueMany: jest.fn(async (pairs: unknown[]) => pairs.length),
      jobCounts: jest.fn(async () => ({})),
    };
    const records = {
      markForResync: jest.fn(async () => 4),
      learnerTestsToRetry: jest.fn(async () => [{ userId: 'u9', testId: 't9' }]),
    };
    const loader = { userIdsWithAttempts: jest.fn(async () => ['u1', 'u2']) };
    const controller = new DevRevSyncController(queue as any, records as any, loader as any, {} as any);
    return { controller, queue, records, loader };
  }

  it('answers 409 while the sync is not running', async () => {
    const { controller, queue } = setup(false);
    await expect(controller.resync({ testId: uuid })).rejects.toBeInstanceOf(ConflictException);
    await expect(controller.backfill({ testId: uuid })).rejects.toBeInstanceOf(ConflictException);
    await expect(controller.retryFailed()).rejects.toBeInstanceOf(ConflictException);
    expect(queue.enqueueMany).not.toHaveBeenCalled();
  });

  it('resync clears hashes and queues one learner or all of them', async () => {
    const one = setup();
    expect(await one.controller.resync({ testId: 't1', userId: 'u7' })).toEqual({ queued: 1, recordsMarked: 4 });
    expect(one.records.markForResync).toHaveBeenCalledWith('t1', 'u7');
    expect(one.loader.userIdsWithAttempts).not.toHaveBeenCalled();

    const all = setup();
    await all.controller.resync({ testId: 't1' });
    expect(all.records.markForResync).toHaveBeenCalledWith('t1', undefined);
    expect(all.queue.enqueueMany).toHaveBeenCalledWith([
      { userId: 'u1', testId: 't1' },
      { userId: 'u2', testId: 't1' },
    ]);
  });

  it('backfill keeps hashes, and a dry run queues nothing', async () => {
    const { controller, queue, records } = setup();
    expect(await controller.backfill({ testId: 't1', dryRun: true })).toEqual({
      learners: 2,
      queued: 0,
      dryRun: true,
    });
    expect(queue.enqueueMany).not.toHaveBeenCalled();
    expect(await controller.backfill({ testId: 't1' })).toEqual({ learners: 2, queued: 2, dryRun: false });
    expect(records.markForResync).not.toHaveBeenCalled();
  });

  it('retry-failed re-queues learners with failed records', async () => {
    const { controller, queue } = setup();
    expect(await controller.retryFailed()).toEqual({ queued: 1 });
    expect(queue.enqueueMany).toHaveBeenCalledWith([{ userId: 'u9', testId: 't9' }]);
  });
});
