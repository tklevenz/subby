import { z } from 'zod';
import { ChildSchema, PhotoBlobSchema, type Child, type PhotoBlob } from '../schemas/child.schema';
import { LenientPayloadSchema, LogEntrySchema, type LogEntry } from '../schemas/log.schema';
import type { RecordKind } from './envelope';

// Not in the sync index: the server imports that one, and never sees a body.

/**
 * What a child or log entry looks like inside its encrypted sync record. Device-local fields stay out:
 * photo file paths (the photo itself syncs as an encrypted blob, referenced by `photoBlob`) and Baby Buddy
 * import refs (per-device import bookkeeping).
 */
export type ChildBody = Pick<Child, 'name' | 'birthDate' | 'birthTime' | 'dueDate' | 'sex'> & { photoBlob: PhotoBlob | null };
export type LogBody = Pick<LogEntry, 'childId' | 'logType' | 'startedAt' | 'endedAt' | 'createdBy' | 'payload'>;
/**
 * A device's display name, as its encrypted `device` record (id = that device's id). `tag`: the phone's `installTag`,
 * on its own record only (Android; older apps leave it out).
 */
export type DeviceBody = { name: string; tag?: string };

// What a pulled record's body must look like before it touches the database. Payloads are checked leniently
// (`LenientPayloadSchema`: field types, not values; photo reference well-formed), so values another phone stored
// are never dropped for being unusual, but nothing reaches a screen that would crash it.
const BODY_SCHEMAS: Record<RecordKind, z.ZodTypeAny> = {
  child: ChildSchema.pick({ name: true, birthDate: true, birthTime: true, dueDate: true, sex: true }).extend({ photoBlob: PhotoBlobSchema.nullable() }),
  log: LogEntrySchema.pick({ childId: true, logType: true, startedAt: true, endedAt: true, createdBy: true })
    .extend({ payload: LenientPayloadSchema })
    .refine((l) => l.payload.type === l.logType),
  // A malformed tag is dropped, never the name with it.
  device: z.object({ name: z.string().min(1).max(100), tag: z.string().regex(/^[0-9a-f]{64}$/).optional().catch(undefined) }),
};

/** Whether a decrypted body from another phone is well-formed for its kind. */
export const isValidBody = (kind: RecordKind, body: unknown) => validBody(kind, body) !== null;

/**
 * The body as checked (nulls in optional payload fields become missing), or null when it's malformed. A kind this
 * app doesn't know (from a newer app) is null too, so it's skipped instead of stopping sync.
 */
export function validBody<T>(kind: RecordKind, body: unknown): T | null {
  const schema = BODY_SCHEMAS[kind] as z.ZodTypeAny | undefined;
  const res = schema?.safeParse(body);
  return res?.success ? (res.data as T) : null;
}

/**
 * Two bodies of a kind say word for word the same, once checked (key order and nulls in optional payload fields
 * aside). False when either is malformed.
 */
export function sameBody(kind: RecordKind, a: unknown, b: unknown): boolean {
  const x = validBody(kind, a);
  const y = validBody(kind, b);
  return x !== null && y !== null && sortedJson(x) === sortedJson(y);
}

const sortedJson = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
