import { bigint, boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { DeviceLogEntry } from '@subby/shared/crypto';

// Nothing here is readable user data: ids, public keys, signatures, versions and ciphertext.

export const families = pgTable('families', {
  id: uuid('id').primaryKey(),
  /** Last sync sequence number handed out in this family. */
  seq: bigint('seq', { mode: 'number' }).notNull().default(0),
  currentEpoch: integer('current_epoch').notNull().default(1),
  /** Recovery signing key from the device log, so the recovery key can find its family to log in. */
  recoverySignKey: text('recovery_sign_key').unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * Restores from a backup so far (`admin.js restored`) and the family's seq right after the last one. Phones that
   * saw an older count sync everything again, so what the server lost comes back from them.
   */
  restoreGen: integer('restore_gen').notNull().default(0),
  restoredSeq: bigint('restored_seq', { mode: 'number' }),
  /**
   * Whether phones may give back device log entries (`families/me/log/restore`): opened by `admin.js restored`, closed
   * by the family's next ordinary log change (an append or a rotation). Phones give back what the server lost on
   * their first sync after a restore, before they change anything; past that, a restore is only a way around appends'
   * rules (the device limit, epochs with their keys).
   */
  logRestorable: boolean('log_restorable').notNull().default(false),
  /** When a phone last pulled (updated at most daily). Hosted: a year without one deletes the family (Housekeeping). */
  lastActiveAt: timestamp('last_active_at', { withTimezone: true }).notNull().defaultNow(),
  /** When Housekeeping last woke the family's phones because it had gone quiet (month 11). */
  inactivityPingedAt: timestamp('inactivity_pinged_at', { withTimezone: true }),
  /** Its rows in `records` and their ciphertext (characters of `data`), kept by each push for the family's caps. */
  recordCount: integer('record_count').notNull().default(0),
  dataBytes: bigint('data_bytes', { mode: 'number' }).notNull().default(0),
  /**
   * Hosted payments: when a refund, or a purchase moving to another family, last lowered the family's device limit.
   * Devices over the limit then get 48 hours of grace, as at the trial's end (`Entitlements`).
   */
  limitLoweredAt: timestamp('limit_lowered_at', { withTimezone: true }),
});

/** The signed, hash-chained membership log, stored verbatim; verified on every append. */
export const deviceLog = pgTable(
  'device_log',
  {
    familyId: uuid('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    index: integer('index').notNull(),
    entry: jsonb('entry').$type<DeviceLogEntry>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.familyId, t.index] })],
);

/** Current members, derived from the log (for auth lookups). Removed devices stay with active = false. */
export const devices = pgTable(
  'devices',
  {
    id: uuid('id').primaryKey(),
    familyId: uuid('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    signKey: text('sign_key').notNull(),
    active: boolean('active').notNull().default(true),
    /** When it joined: the join order decides which devices write within the family's limit (hosted payments). */
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // Postgres doesn't index foreign keys by itself: every family lookup (and the cascade on delete) would scan.
  (t) => [index('devices_family_idx').on(t.familyId)],
);

/** Family keys sealed to one recipient (device id or 'recovery') per epoch. */
export const familyKeys = pgTable(
  'family_keys',
  {
    familyId: uuid('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    epoch: integer('epoch').notNull(),
    recipient: text('recipient').notNull(),
    sealed: text('sealed').notNull(),
  },
  (t) => [primaryKey({ columns: [t.familyId, t.epoch, t.recipient] })],
);

/** Bearer tokens, stored as sha256. `deviceId` is 'recovery' for a recovery-key session. */
export const sessions = pgTable(
  'sessions',
  {
    tokenHash: text('token_hash').primaryKey(),
    familyId: uuid('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    deviceId: text('device_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  // Dropped by family and device on removal, and by expiry in housekeeping.
  (t) => [index('sessions_family_device_idx').on(t.familyId, t.deviceId), index('sessions_expires_idx').on(t.expiresAt)],
);

export const invites = pgTable(
  'invites',
  {
    id: uuid('id').primaryKey(),
    familyId: uuid('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    /** sha256 of the claim key; the invite secret itself never reaches the server. */
    claimHash: text('claim_hash').notNull(),
    status: text('status', { enum: ['open', 'claimed', 'approved'] }).notNull().default('open'),
    claimant: jsonb('claimant').$type<{ deviceId: string; signKey: string; boxKey: string; mac: string }>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('invites_family_idx').on(t.familyId), index('invites_expires_idx').on(t.expiresAt)],
);

/**
 * Encrypted files (photos), stored in the blob store under `id`. `recordId` is the record that lists the
 * blob (null until one does; unlinked blobs are swept after a day). Size is kept for quotas.
 */
export const blobs = pgTable(
  'blobs',
  {
    id: uuid('id').primaryKey(),
    familyId: uuid('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    recordId: uuid('record_id'),
    size: integer('size').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('blobs_family_record_idx').on(t.familyId, t.recordId)],
);

/** Push: one token per device (removed with the device, or when the push service drops it). */
export const pushTokens = pgTable(
  'push_tokens',
  {
    deviceId: uuid('device_id').primaryKey(),
    familyId: uuid('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    token: text('token').notNull(),
    /** `android` (an FCM token) or `ios` (an APNs token). Older rows held Expo tokens; FCM refuses them and they're dropped. */
    platform: text('platform').notNull().default('android'),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('push_tokens_family_idx').on(t.familyId)],
);

/** Encrypted records; the newest version per id (last writer wins), tombstones with a sealed empty body. */
export const records = pgTable(
  'records',
  {
    familyId: uuid('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    id: uuid('id').notNull(),
    kind: text('kind', { enum: ['child', 'log', 'device'] }).notNull(),
    epoch: integer('epoch').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    deviceId: uuid('device_id').notNull(),
    deleted: boolean('deleted').notNull(),
    data: text('data'),
    seq: bigint('seq', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.familyId, t.id] }), index('records_family_seq_idx').on(t.familyId, t.seq)],
);

/**
 * Store purchases on the hosted server (PROJECT.md §3), verified with the store. No personal data: a hash of
 * the store's purchase id, the product, the family it's tied to and the device that sent it.
 */
export const purchases = pgTable(
  'purchases',
  {
    /**
     * `google:` + sha256 of the purchase token, `apple:` + the original transaction id, `test:` + sha256 of a
     * test-store token, or `grant:` + a random id (given with the admin command, no payment).
     */
    id: text('id').primaryKey(),
    store: text('store', { enum: ['google', 'apple', 'test', 'grant'] }).notNull(),
    kind: text('kind', { enum: ['backup', 'family', 'upgrade'] }).notNull(),
    /** The device that sent it (bought or restored it) last. */
    deviceId: uuid('device_id').notNull(),
    /** The family it unlocks, one at a time; deleted with it (a restore brings it back, checked with the store). */
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    /** When it last moved here from another family (at most once in `MOVE_INTERVAL_MS`). */
    movedAt: timestamp('moved_at', { withTimezone: true }),
    /** Refunded or revoked by the store. */
    revoked: boolean('revoked').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('purchases_family_idx').on(t.familyId)],
);
