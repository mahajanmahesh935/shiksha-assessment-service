import { createHash } from 'crypto';

/**
 * A DevRev field map with names WITHOUT the tnt__ prefix (as in the schema
 * files); toCustomFields() adds it. undefined, null and '' mean "don't send".
 */
export type FieldMap = Record<string, string | number | boolean | string[] | null | undefined>;

export function toCustomFields(fields: FieldMap): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    out[`tnt__${key}`] = value;
  }
  return out;
}

/** Stable sha256 of a payload, to skip API calls when nothing changed. */
export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
