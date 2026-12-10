import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum DevRevSyncStatus {
  PENDING = 'PENDING',
  SYNCED = 'SYNCED',
  /** Failed in a way retrying can fix (network, 429, 5xx, database, parent missing). */
  FAILED = 'FAILED',
  /**
   * DevRev refused the write (schema error, invalid enum, other 4xx).
   * Never retried automatically: fix the cause, then resync.
   */
  REJECTED = 'REJECTED',
  SKIPPED = 'SKIPPED',
  DRY_RUN = 'DRY_RUN',
}

/**
 * DevRev record types. This service writes alp_assignment,
 * alp_assignment_response, elp_survey_submission and elp_survey_answer; it
 * only looks up (or, with DEVREV_SYNC_CREATE_PARENTS, creates stubs of) the
 * parents.
 */
export enum DevRevLeafType {
  REV_USER = 'rev_user',
  ASPIRE_COHORT = 'aspire_cohort',
  ALP_ENROLLMENT = 'alp_enrollment',
  ALP_ASSIGNMENT = 'alp_assignment',
  ALP_ASSIGNMENT_RESPONSE = 'alp_assignment_response',
  ELP_SURVEY_SUBMISSION = 'elp_survey_submission',
  ELP_SURVEY_ANSWER = 'elp_survey_answer',
}

/**
 * One row per DevRev record this service writes or looks up: maps our key to
 * the DevRev ID and holds the sync state. The DDL is in
 * docs/devrev/devrev-sync.sql (applied by hand; synchronize is off).
 */
@Entity('DevRevSync')
@Index('uq_devrev_sync_key', ['leafType', 'externalId'], { unique: true })
export class DevRevSync {
  @PrimaryGeneratedColumn('uuid')
  devRevSyncId: string;

  @Column({ type: 'varchar', length: 64 })
  leafType: DevRevLeafType;

  /** Our key (devrev-keys.ts), sent as tnt__external_id (external_ref for Rev Users). */
  @Column({ type: 'varchar', length: 255 })
  externalId: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  uniqueKey: string | null;

  /** don:... once created or found in DevRev. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  devrevId: string | null;

  /** The learner; NO_USER_ID for aspire_cohort rows. */
  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'uuid', nullable: true })
  cohortId: string | null;

  @Column({ type: 'uuid', nullable: true })
  testId: string | null;

  /** For alp_assignment_response and elp_survey_answer rows. */
  @Column({ type: 'uuid', nullable: true })
  questionId: string | null;

  /** sha256 of the last payload sent; unchanged payloads skip the API call. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  payloadHash: string | null;

  @Column({ type: 'varchar', length: 16, default: DevRevSyncStatus.PENDING })
  status: DevRevSyncStatus;

  @Column({ type: 'integer', default: 0 })
  attempts: number;

  /** Error code and field name only, never the payload or DevRev's message. */
  @Column({ type: 'text', nullable: true })
  lastError: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastSyncedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

/** userId for rows that belong to no learner (aspire_cohort lookups). */
export const NO_USER_ID = '00000000-0000-0000-0000-000000000000';
