import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { IsBoolean, IsOptional, IsUUID } from 'class-validator';
import { Repository } from 'typeorm';
import { AssignmentSourceLoader } from './assignment-source.loader';
import { DevRevRecordService } from './devrev-record.service';
import { ADMIN_KEY_HEADER, DevRevSyncAdminGuard } from './devrev-sync-admin.guard';
import { DevRevSyncQueue } from './devrev-sync.queue';
import { DevRevSync, DevRevSyncStatus } from './entities/devrev-sync.entity';

export class DevRevResyncDto {
  @IsUUID()
  testId: string;

  /** One learner; omit for every learner with an attempt on the test. */
  @IsOptional()
  @IsUUID()
  userId?: string;
}

export class DevRevBackfillDto {
  @IsUUID()
  testId: string;

  /** Count the learners that would be queued, and queue nothing. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

/**
 * Admin endpoints for the DevRev sync. All need the x-devrev-sync-key header
 * (DevRevSyncAdminGuard). Every endpoint except status answers 409 while the
 * sync is not running.
 */
@ApiTags('DevRev Sync')
@ApiHeader({ name: ADMIN_KEY_HEADER, required: true, description: 'DEVREV_SYNC_ADMIN_KEY' })
@UseGuards(DevRevSyncAdminGuard)
@Controller('devrev-sync')
export class DevRevSyncController {
  constructor(
    private readonly queue: DevRevSyncQueue,
    private readonly records: DevRevRecordService,
    private readonly loader: AssignmentSourceLoader,
    @InjectRepository(DevRevSync)
    private readonly syncRepository: Repository<DevRevSync>,
  ) {}

  /**
   * Re-send one learner, or every learner with an attempt on the test, in
   * full (stored payload hashes are cleared). Use after fixing data or a
   * DevRev schema problem.
   */
  @Post('resync')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Re-send a test (or one learner on it) to DevRev in full' })
  async resync(@Body() body: DevRevResyncDto) {
    this.requireRunning();
    const userIds = body.userId ? [body.userId] : await this.loader.userIdsWithAttempts(body.testId);
    const recordsMarked = await this.records.markForResync(body.testId, body.userId);
    const queued = await this.queue.enqueueMany(userIds.map((userId) => ({ userId, testId: body.testId })));
    return { queued, recordsMarked };
  }

  /**
   * Queue every learner with an attempt on the test. Hashes are kept, so a
   * repeat only sends what changed. Run after the user service's backfill of
   * the same cohort, so the parents exist.
   */
  @Post('backfill')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Queue every learner of a test for DevRev sync' })
  async backfill(@Body() body: DevRevBackfillDto) {
    this.requireRunning();
    const userIds = await this.loader.userIdsWithAttempts(body.testId);
    const queued = body.dryRun
      ? 0
      : await this.queue.enqueueMany(userIds.map((userId) => ({ userId, testId: body.testId })));
    return { learners: userIds.length, queued, dryRun: !!body.dryRun };
  }

  /** Counts by record type and status, queue counts, and the latest 50 FAILED or REJECTED records. */
  @Get('status')
  @ApiOperation({ summary: 'DevRev sync state' })
  async status(@Query('testId', new ParseUUIDPipe({ optional: true })) testId?: string) {
    const counts = this.syncRepository
      .createQueryBuilder('s')
      .select('s.leafType', 'leafType')
      .addSelect('s.status', 'status')
      .addSelect('COUNT(*)::int', 'count')
      .groupBy('s.leafType')
      .addGroupBy('s.status');
    const failures = this.syncRepository
      .createQueryBuilder('s')
      .select([
        's.leafType',
        's.externalId',
        's.userId',
        's.cohortId',
        's.testId',
        's.questionId',
        's.status',
        's.attempts',
        's.lastError',
        's.updatedAt',
      ])
      .where('s.status IN (:...failed)', { failed: [DevRevSyncStatus.FAILED, DevRevSyncStatus.REJECTED] })
      .orderBy('s.updatedAt', 'DESC')
      .limit(50);
    if (testId) {
      counts.where('s.testId = :testId', { testId });
      failures.andWhere('s.testId = :testId', { testId });
    }
    const [records, recentFailures, queue] = await Promise.all([
      counts.getRawMany(),
      failures.getMany(),
      this.queue.jobCounts(),
    ]);
    return { running: this.queue.isRunning, queue, records, recentFailures };
  }

  /**
   * Re-queue learner/test pairs with a FAILED record. REJECTED records
   * (schema errors and other 4xx) need a fix and a resync. Meant for an
   * external scheduler, e.g. every 15 minutes.
   */
  @Post('cron/retry-failed')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Re-queue learners with failed DevRev records' })
  async retryFailed() {
    this.requireRunning();
    const queued = await this.queue.enqueueMany(await this.records.learnerTestsToRetry());
    return { queued };
  }

  private requireRunning(): void {
    if (!this.queue.isRunning) {
      throw new ConflictException(
        'DevRev sync is not running (check DEVREV_SYNC_ENABLED, DEVREV_SYNC_ASSIGNMENT and DEVREV_SYNC_API_TOKEN)',
      );
    }
  }
}
