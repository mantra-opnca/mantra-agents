import { isObject, type Json, type JsonObject } from "./native.ts";

/** Keys whose values identify or list subjects. A routine summary carries their count, never them. */
const SUBJECT_KEYS = new Set(["subject", "subject_id", "subjects", "subject_ids"]);

/**
 * A copy with subject identities and subject-level rows replaced by a statement that they were
 * withheld. Counts are kept: a denominator is never changed by redaction.
 */
export function withoutSubjects(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutSubjects);
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, inner] of Object.entries(value)) {
    if (SUBJECT_KEYS.has(key)) {
      out[key] = Array.isArray(inner)
        ? { withheld: "subject_level", count: inner.length }
        : { withheld: "subject_level" };
    } else {
      out[key] = withoutSubjects(inner);
    }
  }
  return out;
}

export function jsonBytes(value: Json): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** What stands in for a block too large to return: its size and outline, said as truncation. */
export function outline(value: Json, bytes: number): JsonObject {
  if (Array.isArray(value)) return { truncated: true, json_bytes: bytes, type: "array", length: value.length };
  if (isObject(value)) return { truncated: true, json_bytes: bytes, type: "object", keys: Object.keys(value) };
  return { truncated: true, json_bytes: bytes, type: typeof value };
}

/** The value, or its outline when its JSON is over `maxBytes`. */
export function bounded(value: Json, maxBytes: number): Json {
  const bytes = jsonBytes(value);
  return bytes <= maxBytes ? value : outline(value, bytes);
}

/** Each member bounded on its own, so one large block does not hide the small ones beside it. */
export function boundedMembers(value: JsonObject, maxBytesEach: number): JsonObject {
  const out: JsonObject = {};
  for (const [key, inner] of Object.entries(value)) out[key] = bounded(inner, maxBytesEach);
  return out;
}

export interface Page<T> {
  items: T[];
  total: number;
  next_cursor: string | null;
}

/** A page of a list in its native order. The cursor is an opaque offset. */
export function page<T>(items: readonly T[], cursor: string | undefined, limit: number): Page<T> {
  let offset = 0;
  if (cursor !== undefined) {
    const match = /^o:(\d+)$/.exec(cursor);
    if (!match) throw new Error(`'${cursor}' is not a cursor this adapter gave`);
    offset = Number(match[1]);
  }
  const slice = items.slice(offset, offset + limit);
  const next = offset + limit < items.length ? `o:${offset + limit}` : null;
  return { items: [...slice], total: items.length, next_cursor: next };
}
