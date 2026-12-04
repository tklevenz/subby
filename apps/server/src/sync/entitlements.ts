import { HttpException, Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, sum } from 'drizzle-orm';
import {
  DEVICE_LIMITS,
  GRACE_MS,
  HOSTED_PHOTO_BYTES,
  INACTIVE_DELETE_DAYS,
  TRIAL_DEVICE_LIMIT,
  TRIAL_MS,
  tierOf,
  type EntitlementResponse,
  type FamilyFullResponse,
  type SyncAccess,
  type Tier,
} from '@subby/shared/sync';
import { CONFIG, type Config } from '../config';
import { DB, schema, type Db, type Tx } from '../db/db';

/** 402: this device is over its family's limit, and its grace is over; it can still pull. The app shows the unlock screen. */
export const notUnlocked = () => new HttpException({ statusCode: 402, message: 'This device needs Subby Sync unlocked to write' }, 402);

/** 409: an `add` would take the family over its device limit. */
export const familyFull = (deviceLimit: number) => {
  const body: FamilyFullResponse = { statusCode: 409, message: 'This family has no room for another device', familyFull: true, deviceLimit };
  return new HttpException(body, 409);
};

type DeviceAccess = { id: string; access: SyncAccess; graceEndsAt: number | null };

export type FamilyAccess = {
  tier: Tier;
  /** Null: unlimited (self-hosted). */
  deviceLimit: number | null;
  trialEndsAt: number | null;
  trialStartsOnJoin: boolean;
  devices: DeviceAccess[];
};

/**
 * Who may sync (PROJECT.md §3). Self-hosted servers: everyone, always. Hosted: a family syncs with up to 10 devices
 * during its 14-day trial (from when a second device first joined); after it, with as many as its purchases allow
 * (Backup 1, Family or the upgrade 10, none 0). The devices that joined first write; the others only pull, after
 * 48 hours of grace from the trial's end or from a refund or move that lowered the limit (not for a device that
 * joined after that). Joining over the limit is refused (`roomFor`), except by the recovery key.
 */
@Injectable()
export class Entitlements {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(DB) private readonly db: Db,
  ) {}

  get hosted() {
    return this.config.mode === 'hosted';
  }

  /** The family's tier from its purchases that weren't refunded. */
  async tier(familyId: string, db: Db | Tx = this.db): Promise<Tier> {
    const rows = await db
      .select({ kind: schema.purchases.kind })
      .from(schema.purchases)
      .where(and(eq(schema.purchases.familyId, familyId), eq(schema.purchases.revoked, false)));
    return tierOf(rows.map((r) => r.kind));
  }

  /**
   * Every active device's access, in join order, plus the family's tier, limit and trial. The trial runs from when
   * the family's second device first joined (removed ones count, so it starts once), or from its creation while a
   * device is alone: sharing is what the trial is for, and a parent setting up sync days before the partner joins
   * shouldn't lose those days.
   */
  async family(familyId: string, now = Date.now(), db: Db | Tx = this.db): Promise<FamilyAccess> {
    const [family] = await db
      .select({ createdAt: schema.families.createdAt, limitLoweredAt: schema.families.limitLoweredAt })
      .from(schema.families)
      .where(eq(schema.families.id, familyId));
    // Removed devices too (few per family): when the second one joined.
    const all = await db
      .select({ id: schema.devices.id, addedAt: schema.devices.addedAt, active: schema.devices.active })
      .from(schema.devices)
      .where(eq(schema.devices.familyId, familyId))
      .orderBy(asc(schema.devices.addedAt), asc(schema.devices.id));
    const members = all.filter((d) => d.active);
    if (!this.hosted || !family) {
      return {
        tier: 'none',
        deviceLimit: null,
        trialEndsAt: null,
        trialStartsOnJoin: false,
        devices: members.map((m): DeviceAccess => ({ id: m.id, access: 'free', graceEndsAt: null })),
      };
    }
    const trialStartsOnJoin = all.length < 2;
    const trialEndsAt = Math.max(family.createdAt.getTime(), all[1]?.addedAt.getTime() ?? 0) + TRIAL_MS;
    const tier = await this.tier(familyId, db);
    const inTrial = now < trialEndsAt;
    const paidLimit = DEVICE_LIMITS[tier];
    // Devices over the limit get grace from when the limit last went down: the trial's end, or a refund or move.
    const loweredAt = Math.max(trialEndsAt, family.limitLoweredAt?.getTime() ?? 0);
    const graceEndsAt = loweredAt + GRACE_MS;
    const devices = members.map((m, i): DeviceAccess => {
      // Within what the family bought: paid, also during the trial (a Backup family's second device is on trial).
      if (i < paidLimit) return { id: m.id, access: 'paid', graceEndsAt: null };
      if (inTrial && i < TRIAL_DEVICE_LIMIT) return { id: m.id, access: 'trial', graceEndsAt: null };
      // Joined after the limit went down (by the recovery key, the only way over it): no grace.
      if (inTrial || m.addedAt.getTime() > loweredAt) return { id: m.id, access: 'readOnly', graceEndsAt: null };
      return { id: m.id, access: now < graceEndsAt ? 'grace' : 'readOnly', graceEndsAt };
    });
    return { tier, deviceLimit: inTrial ? Math.max(TRIAL_DEVICE_LIMIT, paidLimit) : paidLimit, trialEndsAt, trialStartsOnJoin, devices };
  }

  /**
   * Inside the family's locked transaction, before an `add`: whether the family has room for one more device.
   * The recovery key may take it one over (never further): it can only add, so a family that lost its only device
   * (Backup's limit is 1) could otherwise never recover. The recovered device then removes the lost one.
   * A family without a purchase (limit 0, the trial over) can always be recovered, to read: its lost devices still
   * count, and the words must bring the data back. Nobody in it writes, so it isn't a way around Family.
   */
  async roomFor(familyId: string, tx: Tx, { recovery = false } = {}): Promise<{ ok: true } | { ok: false; deviceLimit: number }> {
    if (!this.hosted) return { ok: true };
    const { deviceLimit, devices, trialStartsOnJoin } = await this.family(familyId, Date.now(), tx);
    const limit = deviceLimit ?? Infinity;
    const recoverable = limit || TRIAL_DEVICE_LIMIT;
    // The family's first second device always may: it starts the sharing trial (and the 10 that come with it).
    if (trialStartsOnJoin || devices.length < limit || (recovery && devices.length <= recoverable)) return { ok: true };
    return { ok: false, deviceLimit: limit };
  }

  /** GET /v1/entitlement, for one device. */
  async forDevice(familyId: string, deviceId: string, now = Date.now()): Promise<EntitlementResponse> {
    const f = await this.family(familyId, now);
    const me = f.devices.find((d) => d.id === deviceId);
    return {
      access: me?.access ?? (this.hosted ? 'readOnly' : 'free'),
      tier: f.tier,
      deviceLimit: f.deviceLimit,
      trialEndsAt: f.trialEndsAt,
      trialStartsOnJoin: f.trialStartsOnJoin,
      graceEndsAt: me?.graceEndsAt ?? null,
      devices: f.devices.map(({ id, access }) => ({ id, access })),
      photoBytes: await this.photoBytes(familyId),
      photoLimit: this.hosted ? HOSTED_PHOTO_BYTES : null,
      inactiveDays: this.hosted ? INACTIVE_DELETE_DAYS : null,
    };
  }

  /** Whether this device may write (push records, upload photos). Pulling is always allowed. */
  async canSync(familyId: string, deviceId: string, now = Date.now()): Promise<boolean> {
    if (!this.hosted) return true;
    const { devices } = await this.family(familyId, now);
    const access = devices.find((d) => d.id === deviceId)?.access;
    return access !== undefined && access !== 'readOnly';
  }

  /** Whether the family has room for another encrypted file of `bytes` (2 GB of photos per family when hosted). */
  async canStore(familyId: string, bytes: number, db: Db | Tx = this.db): Promise<boolean> {
    if (!this.hosted) return true;
    return (await this.photoBytes(familyId, db)) + bytes <= HOSTED_PHOTO_BYTES;
  }

  private async photoBytes(familyId: string, db: Db | Tx = this.db) {
    const [row] = await db.select({ total: sum(schema.blobs.size) }).from(schema.blobs).where(eq(schema.blobs.familyId, familyId));
    return Number(row?.total ?? 0);
  }
}
