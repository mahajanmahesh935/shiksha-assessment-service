import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, Not, Repository } from 'typeorm';
import { cohortKeys, enrollmentKeys, revUserKeys } from './devrev-keys';
import { DevRevApiError, DevRevClient, firstArray, idOf } from './devrev.client';
import { DevRevSyncConfig } from './devrev-sync.config';
import { FieldMap, payloadHash, toCustomFields } from './devrev-fields';
import {
  DevRevLeafType,
  DevRevSync,
  DevRevSyncStatus,
  NO_USER_ID,
} from './entities/devrev-sync.entity';

export interface CustomObjectUpsert {
  leafType: DevRevLeafType;
  uniqueKey: string;
  /** Our key, stored in DevRevSync and sent as tnt__external_id. */
  externalId: string;
  /** Sent only when the record is created. Never a learner's name. */
  title: string;
  fields: FieldMap;
  userId: string;
  cohortId: string | null;
  testId: string | null;
  questionId?: string | null;
}

/** A record written (or found) in DevRev: its row and DevRev ID. */
export interface SyncedRecord {
  row: DevRevSync;
  /** The DevRev ID; a placeholder in dry-run, which never stores IDs. */
  devrevId: string;
  /** True when the payload was unchanged and no call was made. */
  unchanged: boolean;
}

/**
 * A record's parent isn't in DevRev and DEVREV_SYNC_CREATE_PARENTS is off.
 * Retryable: the user service's own sync is expected to create it.
 */
export class ParentMissingError extends Error {
  readonly retryable = true;
  constructor(
    readonly parent: DevRevLeafType,
    readonly key: string,
  ) {
    super(`${parent} ${key} is not in DevRev yet`);
    this.name = 'ParentMissingError';
  }
}

const TENANT_FRAGMENT = { tenant_fragment: true };

/** Rounds of retry-failed a record gets after its job used up its attempts. */
export const AUTO_RETRY_ROUNDS = 3;

const OWN_LEAF_TYPES = [
  DevRevLeafType.ALP_ASSIGNMENT,
  DevRevLeafType.ALP_ASSIGNMENT_RESPONSE,
  DevRevLeafType.ELP_SURVEY_SUBMISSION,
  DevRevLeafType.ELP_SURVEY_ANSWER,
];

function requireId(response: any, what: string): string {
  const id = idOf(response);
  if (!id) throw new Error(`DevRev returned no id for ${what}`);
  return id;
}

/**
 * Writes single DevRev records and keeps DevRevSync in step with them.
 * Every method is safe to repeat: creates carry a unique_key, a 409 means
 * the record exists and it is found and updated, and Rev Users are found by
 * external_ref. Ported from the user service / LMS.
 */
@Injectable()
export class DevRevRecordService {
  private readonly logger = new Logger('DevRevSync');

  constructor(
    private readonly client: DevRevClient,
    private readonly config: DevRevSyncConfig,
    @InjectRepository(DevRevSync)
    private readonly syncRepository: Repository<DevRevSync>,
  ) {}

  /** Create or update one custom object by unique_key. */
  async upsertCustomObject(input: CustomObjectUpsert): Promise<SyncedRecord> {
    const row = await this.findOrNewRow(input.leafType, input.externalId, input.userId, {
      cohortId: input.cohortId,
      testId: input.testId,
      questionId: input.questionId ?? null,
    });
    row.uniqueKey = input.uniqueKey;

    const customFields = toCustomFields(input.fields);
    const hash = payloadHash({ customFields });
    if (this.isUnchanged(row, hash)) {
      return { row, devrevId: row.devrevId!, unchanged: true };
    }

    const update = async (id: string) => {
      await this.client.post('custom-objects.update', {
        id,
        custom_schema_spec: TENANT_FRAGMENT,
        custom_fields: customFields,
      });
      return id;
    };

    return this.recording(row, hash, async () => {
      if (row.devrevId) {
        try {
          return await update(row.devrevId);
        } catch (error) {
          // Deleted in DevRev by hand: forget the ID and find or create it again.
          if (!(error instanceof DevRevApiError) || !error.isNotFound) throw error;
          row.devrevId = null;
        }
      }

      // Our row may be gone (or never stored, e.g. after a dry run): look first.
      const existingId = await this.findCustomObjectId(input.leafType, input.externalId);
      if (existingId) return update(existingId);

      try {
        return idOf(
          await this.client.post('custom-objects.create', {
            leaf_type: input.leafType,
            unique_key: input.uniqueKey,
            title: input.title,
            custom_schema_spec: TENANT_FRAGMENT,
            custom_fields: customFields,
          }),
        );
      } catch (error) {
        if (!(error instanceof DevRevApiError) || !error.isConflict) throw error;
      }
      // Created by a concurrent job in the meantime.
      const createdId = await this.findCustomObjectId(input.leafType, input.externalId);
      if (!createdId) {
        // Most likely the list doesn't show a just-created record yet: retry.
        throw new DevRevApiError(
          `${input.leafType}: unique_key exists but no record has external_id ${input.externalId}`,
          'custom-objects.list',
          null,
          true,
          null,
          null,
        );
      }
      return update(createdId);
    });
  }

  /**
   * DevRev ID of a learner's Rev User: the stored row, then a lookup by
   * external_ref, then (if allowed) a create with key fields only.
   */
  async resolveRevUser(userId: string): Promise<string> {
    const externalId = revUserKeys(userId).externalId;
    const row = await this.findRow(DevRevLeafType.REV_USER, externalId);
    if (row?.devrevId) return row.devrevId;

    const found = idOf(
      firstArray(await this.client.post('rev-users.list', { external_ref: [userId] }))[0],
    );
    if (found) {
      await this.rememberId(row, DevRevLeafType.REV_USER, externalId, userId, null, found);
      return found;
    }
    // Dry-run lookups always come back empty: use a placeholder so the
    // record payloads still get logged.
    if (this.config.dryRun) return `don:dry-run:rev_user:${userId}`;
    if (!this.config.createParents) throw new ParentMissingError(DevRevLeafType.REV_USER, userId);

    const created = requireId(
      await this.client.post('rev-users.create', { display_name: userId, external_ref: userId }),
      `rev_user ${userId}`,
    );
    await this.rememberId(row, DevRevLeafType.REV_USER, externalId, userId, null, created);
    this.logger.log(`rev_user ${userId}: created with key fields only`);
    return created;
  }

  /** DevRev ID of a cohort's aspire_cohort record (lookup by tnt__external_id = cohortId). */
  async resolveCohort(cohortId: string): Promise<string> {
    const keys = cohortKeys(cohortId);
    return this.resolveParent({
      leafType: DevRevLeafType.ASPIRE_COHORT,
      keys,
      userId: NO_USER_ID,
      cohortId,
      title: cohortId,
      stubFields: { external_id: keys.externalId, cohort_id: cohortId },
    });
  }

  /**
   * DevRev ID of the learner's alp_enrollment for the cohort (lookup by
   * tnt__external_id = {userId}:{cohortId}). A stub carries the key and
   * reference fields only; the user service fills in the rest.
   */
  async resolveEnrollment(
    userId: string,
    cohortId: string,
    revUserId: string,
    cohortDevrevId: string,
  ): Promise<string> {
    const keys = enrollmentKeys(userId, cohortId);
    return this.resolveParent({
      leafType: DevRevLeafType.ALP_ENROLLMENT,
      keys,
      userId,
      cohortId,
      title: `${userId} · ${cohortId}`,
      stubFields: {
        external_id: keys.externalId,
        aspire_user_id: userId,
        rev_user: revUserId,
        aspire_cohort: cohortDevrevId,
      },
    });
  }

  /** Records that a record could not be written yet, for /status and retry-failed. */
  async markWaiting(
    leafType: DevRevLeafType,
    externalId: string,
    userId: string,
    refs: { cohortId: string | null; testId: string | null },
    reason: string,
  ): Promise<void> {
    const row = await this.findOrNewRow(leafType, externalId, userId, { ...refs, questionId: null });
    row.status = DevRevSyncStatus.FAILED;
    row.attempts = (row.attempts ?? 0) + 1;
    row.lastError = reason.slice(0, 2000);
    await this.syncRepository.save(row);
  }

  /**
   * Clears the stored payload hashes of a test's records (one learner's, or
   * everyone's), so the next sync re-sends them in full.
   */
  async markForResync(testId: string, userId?: string): Promise<number> {
    const result = await this.syncRepository.update(
      { testId, leafType: In(OWN_LEAF_TYPES), ...(userId ? { userId } : {}) },
      { payloadHash: null, status: DevRevSyncStatus.PENDING },
    );
    return result.affected ?? 0;
  }

  /** Count of this service's records already in DevRev for a test (and question). */
  async countSynced(testId: string, questionId?: string): Promise<number> {
    return this.syncRepository.count({
      where: {
        testId,
        ...(questionId ? { questionId } : {}),
        leafType: In(OWN_LEAF_TYPES),
        devrevId: Not(IsNull()),
      },
    });
  }

  /**
   * (userId, testId) pairs with a FAILED record (one retrying can fix) still
   * within AUTO_RETRY_ROUNDS. REJECTED records need a fix and a resync.
   */
  async learnerTestsToRetry(): Promise<Array<{ userId: string; testId: string }>> {
    const rows = await this.syncRepository.find({
      select: ['userId', 'testId'],
      where: {
        status: DevRevSyncStatus.FAILED,
        leafType: In(OWN_LEAF_TYPES),
        userId: Not(NO_USER_ID),
        attempts: LessThan(this.config.maxAttempts * (1 + AUTO_RETRY_ROUNDS)),
      },
    });
    const seen = new Map<string, { userId: string; testId: string }>();
    for (const r of rows) {
      if (r.testId) seen.set(`${r.userId}:${r.testId}`, { userId: r.userId, testId: r.testId });
    }
    return [...seen.values()];
  }

  private async resolveParent(input: {
    leafType: DevRevLeafType;
    keys: { externalId: string; uniqueKey: string };
    userId: string;
    cohortId: string;
    title: string;
    stubFields: FieldMap;
  }): Promise<string> {
    const { leafType, keys } = input;
    const row = await this.findRow(leafType, keys.externalId);
    if (row?.devrevId) return row.devrevId;

    const found = await this.findCustomObjectId(leafType, keys.externalId);
    if (found) {
      await this.rememberId(row, leafType, keys.externalId, input.userId, input.cohortId, found);
      return found;
    }
    if (this.config.dryRun) return `don:dry-run:${leafType}:${keys.externalId}`;
    if (!this.config.createParents) throw new ParentMissingError(leafType, keys.externalId);

    let created: string;
    try {
      created = requireId(
        await this.client.post('custom-objects.create', {
          leaf_type: leafType,
          unique_key: keys.uniqueKey,
          title: input.title,
          custom_schema_spec: TENANT_FRAGMENT,
          custom_fields: toCustomFields(input.stubFields),
        }),
        `${leafType} ${keys.externalId}`,
      );
    } catch (error) {
      if (!(error instanceof DevRevApiError) || !error.isConflict) throw error;
      const existing = await this.findCustomObjectId(leafType, keys.externalId);
      if (!existing) throw error;
      created = existing;
    }
    await this.rememberId(row, leafType, keys.externalId, input.userId, input.cohortId, created);
    this.logger.log(`${leafType} ${keys.externalId}: created with key fields only`);
    return created;
  }

  private async findCustomObjectId(
    leafType: DevRevLeafType,
    externalId: string,
  ): Promise<string | undefined> {
    const list = await this.client.post('custom-objects.list', {
      leaf_type: leafType,
      filter: ['eq', '$custom_fields.tnt__external_id', externalId],
    });
    return idOf(firstArray(list)[0]);
  }

  /** Stores a parent's DevRev ID; this service never writes the parent's fields. */
  private async rememberId(
    row: DevRevSync | null,
    leafType: DevRevLeafType,
    externalId: string,
    userId: string,
    cohortId: string | null,
    devrevId: string,
  ): Promise<void> {
    if (this.config.dryRun) return;
    const target =
      row ?? (await this.findOrNewRow(leafType, externalId, userId, { cohortId, testId: null, questionId: null }));
    target.devrevId = devrevId;
    target.status = DevRevSyncStatus.SYNCED;
    target.lastSyncedAt = new Date();
    await this.syncRepository.save(target);
  }

  private findRow(leafType: DevRevLeafType, externalId: string): Promise<DevRevSync | null> {
    return this.syncRepository.findOne({ where: { leafType, externalId } });
  }

  private async findOrNewRow(
    leafType: DevRevLeafType,
    externalId: string,
    userId: string,
    refs: { cohortId: string | null; testId: string | null; questionId: string | null },
  ): Promise<DevRevSync> {
    const existing = await this.findRow(leafType, externalId);
    if (existing) {
      existing.cohortId = refs.cohortId ?? existing.cohortId;
      existing.testId = refs.testId ?? existing.testId;
      existing.questionId = refs.questionId ?? existing.questionId;
      return existing;
    }
    return this.syncRepository.create({
      leafType,
      externalId,
      userId,
      cohortId: refs.cohortId,
      testId: refs.testId,
      questionId: refs.questionId,
      status: DevRevSyncStatus.PENDING,
      attempts: 0,
    });
  }

  private isUnchanged(row: DevRevSync, hash: string): boolean {
    return (
      !this.config.dryRun &&
      !!row.devrevId &&
      row.payloadHash === hash &&
      row.status === DevRevSyncStatus.SYNCED
    );
  }

  /**
   * Runs one write and records the outcome on the row. In dry-run mode the
   * placeholder ID is returned but not stored, so a later real run creates
   * the record properly.
   */
  private async recording(
    row: DevRevSync,
    hash: string,
    write: () => Promise<string | undefined>,
  ): Promise<SyncedRecord> {
    try {
      const id = await write();
      if (!id) throw new Error(`DevRev returned no id for ${row.leafType} ${row.externalId}`);
      if (this.config.dryRun) {
        row.status = DevRevSyncStatus.DRY_RUN;
      } else {
        row.devrevId = id;
        row.payloadHash = hash;
        row.status = DevRevSyncStatus.SYNCED;
        row.lastSyncedAt = new Date();
      }
      row.attempts = 0;
      row.lastError = null;
      return { row: await this.syncRepository.save(row), devrevId: id, unchanged: false };
    } catch (error) {
      const retryable = error instanceof DevRevApiError ? error.retryable : true;
      row.status = retryable ? DevRevSyncStatus.FAILED : DevRevSyncStatus.REJECTED;
      // Waiting out a rate limit is not a failed attempt.
      if (!(error instanceof DevRevApiError && error.isRateLimited)) {
        row.attempts = (row.attempts ?? 0) + 1;
      }
      // DevRevApiError messages carry only endpoint, status, type and field name.
      row.lastError =
        error instanceof DevRevApiError
          ? error.message.slice(0, 2000)
          : `${(error as Error)?.name ?? 'Error'}: ${(error as Error)?.message ?? 'unknown'}`.slice(0, 2000);
      await this.syncRepository.save(row);
      throw error;
    }
  }
}

