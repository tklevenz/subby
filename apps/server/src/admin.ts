import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, eq, sql } from 'drizzle-orm';
import { loadConfig } from './config';
import { openDb, schema, type Db } from './db/db';
import { Metrics } from './common/metrics';
import { LiveBus } from './live/live';
import { PurchasesService } from './purchases/purchases';
import { PurchaseRefused } from './purchases/stores';
import { Entitlements } from './sync/entitlements';

/**
 * Server-side admin, run inside the container (never over HTTP):
 *   docker compose exec server node dist/admin.js <command>
 * Grants are Backup or Family without a payment (store `grant`), for our own family, support or press. A grant
 * belongs to the family, like a purchase, and goes when it's deleted. Devices see a change on their next sync.
 */
const USAGE = `Usage: node dist/admin.js <command>
  status <family-id>                   tier, who may sync, trial and photo use
  grant <family-id> backup|family      give the family Backup or Family, no payment
  revoke-grants <family-id>            take back every grant
  refund <google-order-number>         pay a Google Play order (GPA.…) back and end what it unlocked
  restored                             after restoring the database from a backup: devices sync everything again`;

/** The admin's grants have no sending device. */
const NOBODY = '00000000-0000-0000-0000-000000000000';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GOOGLE_ORDER = /^GPA\.\d{4}-\d{4}-\d{4}-\d{5}$/;

export async function runAdmin(db: Db, entitlements: Entitlements, purchases: PurchasesService, args: string[], print: (line: string) => void = console.log) {
  const [command, familyId, tier] = args;
  if (command === 'restored') {
    // Each family's devices see the count change on their next pull. They give back what this server lost (newer
    // log entries, records, photos) and refuse old-key records written after the backup (past `restored_seq`).
    const families = await db
      .update(schema.families)
      .set({ restoreGen: sql`${schema.families.restoreGen} + 1`, restoredSeq: sql`${schema.families.seq}`, logRestorable: true })
      .returning({ id: schema.families.id });
    print(`Marked ${families.length} famil${families.length === 1 ? 'y' : 'ies'} as restored. Their devices sync everything again on their next run.`);
    return;
  }
  if (command === 'refund') {
    const orderId = args[1] ?? '';
    if (!GOOGLE_ORDER.test(orderId)) throw new AdminError(USAGE);
    const { paidBack, families } = await purchases.refundGoogleOrder(orderId).catch((e: unknown) => {
      throw e instanceof PurchaseRefused ? new AdminError(e.message) : e;
    });
    print(paidBack ? 'Paid the order back.' : 'Google had already paid this order back.');
    print(families.length ? `Took the purchase from family ${families[0]}. Its devices see it on their next sync.` : 'No family had this purchase any more.');
    return;
  }
  if (!command || !familyId || !UUID.test(familyId)) throw new AdminError(USAGE);
  const [family] = await db.select({ id: schema.families.id }).from(schema.families).where(eq(schema.families.id, familyId));
  if (!family) throw new AdminError(`No family ${familyId} on this server`);

  switch (command) {
    case 'status': {
      const e = await entitlements.forDevice(familyId, NOBODY);
      if (!entitlements.hosted) print('Self-hosted server: everyone syncs for free.');
      if (e.trialEndsAt) print(`Trial ${e.trialEndsAt > Date.now() ? 'until' : 'ended'} ${new Date(e.trialEndsAt).toISOString()}`);
      print(`Tier: ${e.tier}, ${e.devices.length} of ${e.deviceLimit ?? 'unlimited'} devices`);
      for (const d of e.devices) print(`  ${d.id}  ${d.access}`);
      print(`Photos: ${(e.photoBytes / 1024 ** 2).toFixed(1)} MB${e.photoLimit ? ` of ${(e.photoLimit / 1024 ** 3).toFixed(0)} GB` : ''}`);
      return;
    }
    case 'grant': {
      if (tier !== 'backup' && tier !== 'family') throw new AdminError(USAGE);
      await db.insert(schema.purchases).values({ id: `grant:${randomUUID()}`, store: 'grant', kind: tier, deviceId: NOBODY, familyId });
      print(`Granted ${tier === 'family' ? 'Family' : 'Backup'} to ${familyId}.`);
      return;
    }
    case 'revoke-grants': {
      const grants = await db
        .select({ id: schema.purchases.id })
        .from(schema.purchases)
        .where(and(eq(schema.purchases.familyId, familyId), eq(schema.purchases.store, 'grant'), eq(schema.purchases.revoked, false)));
      // As a refund: the devices over the lower limit get their 48 hours (limit_lowered_at).
      const gone = await purchases.setRevoked(grants.map((g) => g.id), true);
      print(`Revoked ${gone.length} grant${gone.length === 1 ? '' : 's'}.`);
      return;
    }
    default:
      throw new AdminError(USAGE);
  }
}

export class AdminError extends Error {}

// Run directly (dist/admin.js), not when imported by tests.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const config = loadConfig(process.env, fileURLToPath(new URL('../drizzle', import.meta.url)));
  const { db, close } = await openDb(config.databaseUrl, config.migrationsFolder);
  try {
    const entitlements = new Entitlements(config, db);
    // Its own live bus reaches no socket: the running server's devices hear of a change on their next sync.
    const purchases = new PurchasesService(config, db, entitlements, new LiveBus(), new Metrics(db, entitlements));
    await runAdmin(db, entitlements, purchases, process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof AdminError ? e.message : e);
    process.exitCode = 1;
  } finally {
    await close();
  }
}
