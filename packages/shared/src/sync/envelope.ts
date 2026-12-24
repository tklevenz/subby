import { bytesToJson, fromBase64, jsonToBytes, toBase64, utf8ToBytes } from '../crypto/bytes';
import { NONCE_BYTES, TAG_BYTES, decrypt, encrypt } from '../crypto/aead';

/**
 * What the server stores per record. It sees the id, kind, key epoch, version and a size step (`paddedSize`), never
 * the content.
 * `child` and `log` are app rows; `device` holds a device's display name (names stay off the device log).
 * (`moved`, from apps that could move a family to another server, is gone: neither server nor app takes it.)
 */
export const RECORD_KINDS = ['child', 'log', 'device'] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export type SyncRecord = {
  id: string;
  kind: RecordKind;
  /** Family key epoch the data is encrypted with. */
  epoch: number;
  /** Last-writer-wins version: edit time, ties broken by the writing device. */
  updatedAt: number;
  deviceId: string;
  deleted: boolean;
  /**
   * base64url(nonce || ciphertext). A tombstone's is an empty body: nothing of the deleted data stays on the
   * server, but the deletion is still sealed with the family key, so a server can't delete on its own.
   * Older apps sent tombstones without data; those are ignored.
   */
  data: string | null;
  /**
   * Encrypted files (photos) this version uses, by random blob id. Only a hint for the server's cleanup:
   * blobs a record stops listing are deleted. Left out, the record's blobs stay as they were. Not part of
   * the AAD; the reference that matters (id + key) is inside the ciphertext.
   */
  blobs?: string[];
};

export type RecordMeta = Omit<SyncRecord, 'data' | 'epoch'>;

/** Family keys by epoch. A device keeps every epoch it was given so older records stay readable. */
export type FamilyKeys = ReadonlyMap<number, Uint8Array>;

// The metadata is authenticated with the ciphertext, so the server can't move data between records,
// replay it under another version or resurrect a tombstone with old content.
const aad = (m: RecordMeta, epoch: number) =>
  utf8ToBytes(JSON.stringify(['subby/record/v1', m.id, m.kind, epoch, m.updatedAt, m.deviceId, m.deleted]));

/** The most a sealed record may be, in bytes (`data` decoded). Here, not in `protocol.ts`, which imports this file. */
export const MAX_RECORD_DATA = 256 * 1024;

/** The smallest sealed record: every common entry fits (99.5 % of production's on 2026-12-24 did, avg 264 bytes). */
export const MIN_SEALED_BYTES = 512;
const SEAL_OVERHEAD = NONCE_BYTES + TAG_BYTES;

/**
 * The sealed size a record of `plainBytes` is padded to: at least `MIN_SEALED_BYTES`, then the next power of two,
 * at most `MAX_RECORD_DATA` (a larger one isn't padded: the server refuses it either way). Exact sizes would tell
 * the server what kind of entry each is (a wet diaper 173 bytes, a temperature 180, a medication 233) and roughly
 * how long a note is; in steps, every common entry looks the same, and a long note only gives away its power of two.
 */
export function paddedSize(plainBytes: number): number {
  const sealed = plainBytes + SEAL_OVERHEAD;
  if (sealed > MAX_RECORD_DATA) return sealed;
  let step = MIN_SEALED_BYTES;
  while (step < sealed) step *= 2;
  return Math.min(step, MAX_RECORD_DATA);
}

/**
 * The body's JSON with trailing spaces up to its size step. JSON allows whitespace after the value, so every app
 * and the bridge read padded records as before, with no format change; older ones simply sent them unpadded.
 * Tombstones aren't padded: the server sees `deleted` anyway, and their body is always `null`.
 */
function padded(json: Uint8Array): Uint8Array {
  const out = new Uint8Array(paddedSize(json.length) - SEAL_OVERHEAD);
  if (out.length <= json.length) return json;
  out.set(json);
  out.fill(0x20, json.length);
  return out;
}

export function sealRecord(key: Uint8Array, epoch: number, meta: RecordMeta, body: unknown): SyncRecord {
  const plain = meta.deleted ? jsonToBytes(null) : padded(jsonToBytes(body));
  return { ...meta, epoch, data: toBase64(encrypt(key, plain, aad(meta, epoch))) };
}

/** A record that can't be genuine (an unsealed tombstone): skip it rather than apply it. */
export class UnsealedRecordError extends Error {}

/**
 * The decrypted body, or null for a tombstone. Throws if the key for its epoch is missing or the data was
 * altered, and `UnsealedRecordError` for a record without data.
 */
export function openRecord<T>(keys: FamilyKeys, record: SyncRecord): T | null {
  if (record.data === null) throw new UnsealedRecordError(`Record ${record.id} has no data`);
  const key = keys.get(record.epoch);
  if (!key) throw new Error(`No family key for epoch ${record.epoch}`);
  const { data, epoch, blobs: _, ...meta } = record;
  const body = bytesToJson<T>(decrypt(key, fromBase64(data), aad(meta, epoch)));
  return record.deleted ? null : body;
}
