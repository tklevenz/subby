import { z } from 'zod';
import { MAX_RECORD_DATA, RECORD_KINDS } from './envelope';

/**
 * The sync server's HTTP contract (v1), shared by the server (validation) and the app (typed client).
 * Every value the server stores is either public key material, a signature, or ciphertext.
 */

/**
 * base64url, at most `max` characters (keys, signatures and sealed keys are far shorter than the default). A length
 * of 4n+1 can't be decoded, so it's refused here rather than failing later.
 */
const b64Of = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[A-Za-z0-9_-]*$/, 'Expected base64url')
    .refine((s) => s.length % 4 !== 1, 'Not valid base64url');
const b64 = b64Of(1024);
/** Box public keys (1622 characters) and keys sealed to them (1590): ML-KEM's are long. */
const b64Box = b64Of(2048);
/** Postgres integer columns (epochs, log indexes) hold 32 bits. */
const int32 = z.number().int().nonnegative().max(2 ** 31 - 1);
const uuid = z.uuid();
/** Who a sealed family key is for: a device id, or the recovery key. */
export const recipient = z.union([uuid, z.literal('recovery')]);

export const DeviceLogEntrySchema = z
  .object({
    index: int32,
    prev: z.string().max(128),
    type: z.enum(['create', 'add', 'remove', 'setRecovery', 'epoch']),
    /** A device's UUID; `'recovery'` only on setRecovery (which names the recovery key). */
    deviceId: recipient,
    signKey: b64.nullable(),
    boxKey: b64Box.nullable(),
    epoch: int32.positive().nullable(),
    keyHash: b64.nullable(),
    closedSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    signer: recipient,
    at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sig: b64,
  })
  .refine((e) => e.type === 'setRecovery' || uuid.safeParse(e.deviceId).success, { path: ['deviceId'], message: 'Expected a device id (UUID)' });

// --- families -----------------------------------------------------------------------------------------

/** POST /v1/families: the first device creates the family with its signed `create` entry (committing to the epoch-1 key) and that key sealed to itself. */
export const CreateFamilySchema = z.object({
  familyId: uuid,
  entry: DeviceLogEntrySchema,
  /** The epoch-1 family key, sealed to the creating device. */
  sealedKey: b64Box,
});

/**
 * The longest device log the server keeps. Each pairing, removal, key rotation and recovery-key change adds an
 * entry or two, so a real family stays far below this; the server refuses entries past it (409).
 */
export const MAX_LOG_ENTRIES = 1000;

/** POST /v1/families/me/log: adds, removes and recovery changes. Epochs go through /v1/keys/rotate. */
export const AppendLogSchema = z.object({ entry: DeviceLogEntrySchema });
/**
 * POST /v1/families/me/log/restore: entries a phone verified that the server lost (restored from a backup), given
 * back as they were signed, epochs included. They must continue the server's log.
 */
export const RestoreLogSchema = z.object({ entries: z.array(DeviceLogEntrySchema).min(1).max(MAX_LOG_ENTRIES) });

// --- auth ---------------------------------------------------------------------------------------------

/** POST /v1/auth/challenge: as a device, or as the recovery key (found by its signing key). */
export const ChallengeRequestSchema = z.union([
  z.object({ deviceId: uuid }),
  z.object({ recoverySignKey: b64 }),
]);
export type ChallengeResponse = { challenge: string; expiresAt: number };

/** POST /v1/auth/verify: signature over `authMessage(challenge)`. */
export const VerifyRequestSchema = z.object({ challenge: b64, signature: b64 });
export type VerifyResponse = { token: string; expiresAt: number; familyId: string; deviceId: string };

export const AUTH_CONTEXT = 'subby/auth/v1';

// --- keys ---------------------------------------------------------------------------------------------

export type SealedKey = { epoch: number; recipient: string; sealed: string };
/**
 * GET /v1/keys: every epoch sealed for the caller. `currentEpoch` is only a hint: phones take the current epoch
 * from the verified device log and check each key against its commitment there (`openFamilyKey`).
 */
export type KeysResponse = {
  currentEpoch: number;
  keys: SealedKey[];
  /**
   * Members (device ids, or 'recovery') lacking some epochs, e.g. after an approval whose grant failed. Any phone
   * holding those keys grants them, sealed only to public keys from the verified log. Empty for the recovery key.
   */
  missing: { recipient: string; epochs: number[] }[];
};

/** POST /v1/keys/grant: give a new member (or the recovery key) all existing epochs. */
export const GrantKeysSchema = z.object({
  recipient,
  keys: z.array(z.object({ epoch: int32.positive(), sealed: b64Box })).min(1).max(10_000),
});

/**
 * POST /v1/keys/rotate: a new epoch in one step: the signed `epoch` log entry (committing to the key) and the key
 * sealed to every current member (and the recovery key, if set).
 */
export const RotateKeysSchema = z.object({
  entry: DeviceLogEntrySchema,
  sealed: z.record(recipient, b64Box).refine((r) => Object.keys(r).length <= 1000, 'Too many recipients'),
});

// --- invites (pairing) --------------------------------------------------------------------------------

/**
 * POST /v1/invites. The QR code holds the one-time secret; the server only gets `claimHash`, the sha256 of a
 * claim key derived from it, so it can't compute the pairing code. See `invite.ts`.
 */
export const CreateInviteSchema = z.object({ inviteId: uuid, claimHash: b64 });

/** POST /v1/invites/:id/claim (no auth; proves the claim key). `mac` lets the inviting device check the keys. */
export const ClaimInviteSchema = z.object({
  claimKey: b64,
  deviceId: uuid,
  signKey: b64,
  boxKey: b64Box,
  mac: b64,
});

export type InviteStatus = 'open' | 'claimed' | 'approved' | 'expired';
/** GET /v1/invites/:id (the inviter) and POST /v1/invites/:id/status (the claimant, with its claim key). */
export type InviteResponse = {
  status: InviteStatus;
  familyId: string;
  claimant: { deviceId: string; signKey: string; boxKey: string; mac: string } | null;
};
export const InviteStatusSchema = z.object({ claimKey: b64 });

// --- sync ---------------------------------------------------------------------------------------------

export { MAX_RECORD_DATA };
export const MAX_PUSH = 500;
/**
 * What one family may keep on a server: records (live and deleted) and their ciphertext in all. A long real history
 * is ~10,000 records and a few MB (photos are blobs, counted apart). A push that would go past either is refused
 * (403); deletions and edits that don't grow the family still go through.
 */
export const MAX_FAMILY_RECORDS = 250_000;
export const MAX_FAMILY_DATA_BYTES = 256 * 1024 ** 2;
/**
 * The newest edit wins, by the writing phone's clock. A record dated further ahead of the server's clock than this
 * is refused (reported stale, not stored): a phone whose clock runs ahead would otherwise win over every later edit.
 * It stays pending on that phone until its clock is right again (see `clock.ts`).
 */
export const MAX_CLOCK_AHEAD_MS = 24 * 60 * 60 * 1000;
/**
 * The server's request body limit. MAX_PUSH records of MAX_RECORD_DATA each wouldn't fit, so clients also split a
 * push by size (`pushChunks`).
 */
export const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

/**
 * Splits records into pushes whose ciphertext stays well under MAX_REQUEST_BYTES (half, leaving room for the
 * metadata and JSON). Every record fits on its own, since it's at most MAX_RECORD_DATA.
 */
export function pushChunks<T extends { data?: string | null }>(records: T[], budget = MAX_REQUEST_BYTES / 2): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  let size = 0;
  for (const r of records) {
    const n = r.data?.length ?? 0;
    if (chunk.length && (size + n > budget || chunk.length >= MAX_PUSH)) {
      chunks.push(chunk);
      chunk = [];
      size = 0;
    }
    chunk.push(r);
    size += n;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}
export const MAX_RECORD_BLOBS = 4;

// --- blobs (encrypted files: PUT/GET/DELETE /v1/blobs/:id, application/octet-stream) -------------------

/** Largest encrypted file the server accepts. Photos are picked at 0.7 quality, a few MB at most. */
export const MAX_BLOB_BYTES = 20 * 1024 * 1024;
/** Uploads no record has listed after this long are deleted (an abandoned or rejected upload). */
export const UNLINKED_BLOB_TTL_MS = 24 * 60 * 60 * 1000;

export const SyncRecordSchema = z.object({
  id: uuid,
  kind: z.enum(RECORD_KINDS),
  epoch: int32.positive(),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  deviceId: uuid,
  deleted: z.boolean(),
  data: b64Of(Math.ceil((MAX_RECORD_DATA * 4) / 3)).nullable(),
  blobs: z.array(uuid).max(MAX_RECORD_BLOBS).optional(),
});

/** POST /v1/sync/push */
export const PushSchema = z.object({ records: z.array(SyncRecordSchema).min(1).max(MAX_PUSH) });
/** `stale`: the server has a newer version of these; `newer` carries those versions, so no full re-pull is needed. */
export type PushResponse = { seq: number; accepted: string[]; stale: string[]; newer: PullResponse['records'] };

/**
 * GET /v1/sync/pull?since=<seq>&limit=<n>. `seq` is the last record's, or with none the family's latest (lower than
 * `since` when the server lost data). `restored`: the server was restored from a backup (`gen` counts restores,
 * `seq` was the family's seq right after); a phone that saw an older `gen` syncs everything again.
 */
export type PullResponse = {
  records: (z.infer<typeof SyncRecordSchema> & { seq: number })[];
  seq: number;
  more: boolean;
  restored?: { gen: number; seq: number };
  /** The server's clock (epoch ms), so a phone can tell its own is off (older servers leave it out). */
  time?: number;
};

// --- push (hosted) -------------------------------------------------------------------------------------

/** PUT /v1/push/token: this phone's own push token (FCM on Android, APNs on iOS). `GET /v1/info` says whether the server sends pushes. */
export const RegisterPushSchema = z.object({
  // FCM and APNs tokens are printable ASCII (letters, digits, `:_-`): nothing else is stored.
  token: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/, 'Expected a push token'),
  platform: z.enum(['android', 'ios']).default('android'),
});
/**
 * Whether the server kept the token: only if it can send to that platform (an iPhone on a server without an APNs
 * key isn't kept, and registers again later). Older servers answer 204 with no body: kept.
 */
export type RegisterPushResponse = { kept: boolean };

// --- payments (hosted Subby Sync only; PROJECT.md §3) ---------------------------------------------------

/**
 * Store product ids, the same on Google Play and the App Store. All non-consumable, bought once per store account
 * and tied to one family at a time (PROJECT.md §3). `family`: up to 10 devices, the only one the app sells (since
 * 2026-11-30). Dormant, still verified and counted: `backup` (1 device) and `upgrade` (Backup → Family, which counts
 * as Family on its own).
 */
export const PRODUCTS = { backup: 'sync_backup', family: 'sync_family', upgrade: 'sync_family_upgrade' } as const;
export type ProductKind = keyof typeof PRODUCTS;
export const productKind = (product: string): ProductKind | null =>
  (Object.keys(PRODUCTS) as ProductKind[]).find((k) => PRODUCTS[k] === product) ?? null;

/** What a family has bought: its best purchase. */
export type Tier = 'none' | 'backup' | 'family';
export const tierOf = (kinds: Iterable<ProductKind>): Tier => {
  let tier: Tier = 'none';
  for (const k of kinds) {
    if (k === 'family' || k === 'upgrade') return 'family';
    tier = 'backup';
  }
  return tier;
};
/** How many devices a family may have, by tier, after the trial. */
export const DEVICE_LIMITS: Record<Tier, number> = { none: 0, backup: 1, family: 10 };
/** During the trial a family may have this many devices. */
export const TRIAL_DEVICE_LIMIT = 10;

/** A family syncs fully for this long, from when its second device first joined (from its creation while alone). */
export const TRIAL_MS = 14 * 24 * 60 * 60 * 1000;
/** When the trial ends, or a refund or move lowers the limit, devices over the limit still sync for this long. */
export const GRACE_MS = 48 * 60 * 60 * 1000;
/** A purchase moves to another family at most once in this long (so families can't take turns with one). */
export const MOVE_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
/** Photo storage per family on the hosted server. */
export const HOSTED_PHOTO_BYTES = 2 * 1024 ** 3;
/**
 * Hosted only (D5): a family with no device syncing for this long is deleted from the server (a restore brings its
 * purchases back). The server wakes its devices a month before; each device also warns itself then, with a local
 * notification scheduled after every sync, in case it can't be woken (`INACTIVE_WARN_DAYS`).
 */
export const INACTIVE_DELETE_DAYS = 365;
export const INACTIVE_WARN_DAYS = INACTIVE_DELETE_DAYS - 30;

/**
 * POST /v1/purchases: a store purchase made on this device (or restored). `token` is Google's purchase token, or
 * Apple's signed StoreKit 2 transaction (`jwsRepresentation`). `test`: a pretend store for development, only
 * on servers started with TEST_PURCHASES=1 (`GET /v1/info` says `testPurchases`); its tokens are made up by the app.
 */
export const PurchaseSchema = z.object({
  store: z.enum(['google', 'apple', 'test']),
  product: z.enum([PRODUCTS.backup, PRODUCTS.family, PRODUCTS.upgrade]),
  token: z.string().min(1).max(16_384),
  /** A purchase tied to another family: move it to this one (asked first, see `PurchaseInUseResponse`). */
  move: z.boolean().optional(),
});

/**
 * 409 from POST /v1/purchases: the purchase is tied to another family (this store account bought it there: an
 * earlier family, or a partner sharing the account). Nothing moved; sending it again with `move: true` moves it,
 * unless it moved within `MOVE_INTERVAL_MS` (`movedTooRecently`, with when it may move again).
 */
export type PurchaseInUseResponse = { statusCode: 409; message: string; purchaseInUse: true; movableAt?: number };

/** 409 from POST /v1/purchases: the store has the purchase, but its payment isn't through yet (cash at a shop). */
export type PurchasePendingResponse = { statusCode: 409; message: string; purchasePending: true };

/** 409 from POST /v1/log: an `add` would take the family over its device limit. */
export type FamilyFullResponse = { statusCode: 409; message: string; familyFull: true; deviceLimit: number };

/**
 * Why a device may sync: `free` (a self-hosted server), `trial`, `paid` (within the family's limit), or `grace`.
 * `readOnly`: it pulls but can't push until there's room (an upgrade, or a device removed).
 */
export type SyncAccess = 'free' | 'trial' | 'paid' | 'grace' | 'readOnly';

/** GET /v1/entitlement: this device's access and the family's, for the unlock screens. */
export type EntitlementResponse = {
  access: SyncAccess;
  /** What the family bought ('none' on a self-hosted server). */
  tier: Tier;
  /** How many devices the family may have now (the trial's 10 during it). Null: unlimited (self-hosted). */
  deviceLimit: number | null;
  /** Null on a self-hosted server (no trial, nothing to pay). */
  trialEndsAt: number | null;
  /**
   * Hosted: no second device has joined yet, so when one first does, the trial runs 14 days from then (the trial
   * counts from sharing, not from setting up).
   */
  trialStartsOnJoin: boolean;
  /** When this device's grace ends (only while it's over the limit after the trial or a refund). */
  graceEndsAt: number | null;
  /** Every active device, in join order, and what lets it sync. */
  devices: { id: string; access: SyncAccess }[];
  /** Photo storage used and allowed (null: unlimited). */
  photoBytes: number;
  photoLimit: number | null;
  /** Days without any device syncing after which the server deletes the family (null: never; self-hosted). */
  inactiveDays: number | null;
};

// --- live (WebSocket /v1/live, the token in `Authorization: Bearer …`; older apps send `?token=`) -------

export type LiveMessage =
  | { type: 'seq'; seq: number }
  | { type: 'log'; index: number }
  | { type: 'keys'; epoch: number }
  | { type: 'invite'; inviteId: string; status: InviteStatus }
  /** A purchase, refund or membership change altered who may sync: re-read GET /v1/entitlement. */
  | { type: 'entitlement' }
  /** The heartbeat, every `LIVE_HEARTBEAT_MS`: nothing changed, the socket is alive. Apps replace a quiet socket. */
  | { type: 'ping' };

/**
 * How often the server sends `ping` (and a WebSocket ping, which drops sockets that don't answer). The app can't see
 * WebSocket pings from JS, and Android's never notices a socket the server dropped, so it watches for this message.
 */
export const LIVE_HEARTBEAT_MS = 30_000;
