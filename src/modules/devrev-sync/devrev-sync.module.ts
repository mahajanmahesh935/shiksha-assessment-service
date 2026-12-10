import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CacheModule } from '../cache/cache.module';
import { Test } from '../tests/entities/test.entity';
import { TestAttempt } from '../tests/entities/test-attempt.entity';
import { TestUserAnswer } from '../tests/entities/test-user-answer.entity';
import { AssignmentSourceLoader } from './assignment-source.loader';
import { AssignmentSyncService } from './assignment-sync.service';
import { DevRevClient } from './devrev.client';
import { DevRevRecordService } from './devrev-record.service';
import { DevRevSyncConfig } from './devrev-sync.config';
import { DevRevSyncQueue } from './devrev-sync.queue';
import { DevRevSyncController } from './devrev-sync.controller';
import { DevRevSync } from './entities/devrev-sync.entity';
import { LmsTestContextProvider, TestContextProvider } from './test-context.provider';
import { SurveySyncService } from './survey-sync.service';

/**
 * Syncs learner submissions of flagged tests to DevRev: assignments as
 * alp_assignment and alp_assignment_response, ELP survey forms as
 * elp_survey_submission and elp_survey_answer. See README.md in this folder.
 *
 * Global so the attempt, AI feedback, test and question services can inject
 * DevRevSyncQueue for their hooks without importing this module. Off unless
 * DEVREV_SYNC_ENABLED=true.
 */
@Global()
@Module({
  imports: [
    ConfigModule,
    CacheModule,
    TypeOrmModule.forFeature([DevRevSync, Test, TestAttempt, TestUserAnswer]),
  ],
  controllers: [DevRevSyncController],
  providers: [
    DevRevSyncConfig,
    DevRevClient,
    DevRevRecordService,
    AssignmentSourceLoader,
    { provide: TestContextProvider, useClass: LmsTestContextProvider },
    SurveySyncService,
    AssignmentSyncService,
    DevRevSyncQueue,
  ],
  exports: [DevRevSyncQueue, DevRevRecordService],
})
export class DevRevSyncModule {}
