import { DevRevSyncConfig } from './devrev-sync.config';
import { DevRevSync } from './entities/devrev-sync.entity';

/** Helpers for this module's unit tests only. */

export const TEST_TOKEN = 'secret-sync-token-value';

/** A config as the environment would give it: enabled, real calls, with a token. */
export function testConfig(env: Record<string, string> = {}): DevRevSyncConfig {
  const values: Record<string, string> = {
    DEVREV_SYNC_ENABLED: 'true',
    DEVREV_SYNC_DRY_RUN: 'false',
    DEVREV_SYNC_API_TOKEN: TEST_TOKEN,
    ...env,
  };
  return new DevRevSyncConfig({ get: (key: string) => values[key] } as any);
}

/** Minimal call-recording stub, so this file doesn't need jest's globals. */
function fn<T extends (...a: any[]) => any>(impl: T) {
  const f: any = (...args: any[]) => {
    f.mock.calls.push(args);
    return impl(...args);
  };
  f.mock = { calls: [] as any[][] };
  return f as T & { mock: { calls: any[][] } };
}

/** In-memory stand-in for Repository<DevRevSync>, enough for the record service. */
export function memoryRepo() {
  const rows: DevRevSync[] = [];
  const matches = (row: any, where: any) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  return {
    rows,
    findOne: fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
    create: fn((data: any) => ({ ...data }) as DevRevSync),
    save: fn(async (row: DevRevSync) => {
      if (!rows.includes(row)) rows.push(row);
      return row;
    }),
    find: fn(async () => rows),
    count: fn(async () => rows.length),
  };
}

