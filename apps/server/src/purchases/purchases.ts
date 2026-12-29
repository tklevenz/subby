import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Injectable,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { DEVICE_LIMITS, MOVE_INTERVAL_MS, PRODUCTS, PurchaseSchema, productKind, type EntitlementResponse, type PurchaseInUseResponse, type PurchasePendingResponse } from '@subby/shared/sync';
import { CONFIG, type Config } from '../config';
import { DB, schema, type Db } from '../db/db';
import { familyTransaction } from '../db/lock';
import { parse } from '../common/validate';
import { Metrics } from '../common/metrics';
import { logError } from '../common/errors';
import { Auth, DeviceGuard } from '../auth/auth.guard';
import type { AuthContext } from '../auth/auth.service';
import { LiveBus } from '../live/live';
import { Entitlements } from '../sync/entitlements';
import { AppStore, GooglePlay, googlePurchaseId, PurchaseCancelled, PurchasePending, PurchaseRefused, TestStore, testPurchaseId, type Store } from './stores';

/** Google keeps voided purchases for 30 days; the first check after a start looks that far back. */
const VOIDED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

@Injectable()
export class PurchasesService {
  readonly google: GooglePlay | null;
  readonly apple: AppStore | null;
  readonly test: TestStore | null;
  private voidedCheckedAt: number | null = null;

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(DB) private readonly db: Db,
    @Inject(Entitlements) private readonly entitlements: Entitlements,
    @Inject(LiveBus) private readonly live: LiveBus,
    @Inject(Metrics) private readonly metrics: Metrics,
  ) {
    this.google = config.stores.google ? new GooglePlay(config.stores.google) : null;
    this.apple = config.stores.apple ? new AppStore(config.stores.apple) : null;
    this.test = config.stores.test ? new TestStore() : null;
  }

  /**
   * Records a purchase made (or restored) on this device, after the store confirms it, for this device's family.
   * A purchase unlocks one family at a time: sending it again from the same family changes nothing; one tied to
   * another family (an earlier one, or a partner sharing the store account) moves only with `move` (409
   * `PurchaseInUseResponse` otherwise, never naming that family), and at most once in `MOVE_INTERVAL_MS`.
   */
  async record(auth: AuthContext, purchase: z.infer<typeof PurchaseSchema>): Promise<EntitlementResponse> {
    if (this.config.mode !== 'hosted') throw new BadRequestException('Sync is free on this server: nothing to buy');
    const kind = productKind(purchase.product)!;
    const store: Store | null = purchase.store === 'google' ? this.google : purchase.store === 'apple' ? this.apple : this.test;
    const name = { google: 'the Play Store', apple: 'the App Store', test: 'the test store' }[purchase.store];
    if (!store) throw new ServiceUnavailableException(`Purchases from ${name} aren't set up on this server`);

    let verified;
    try {
      verified = await store.verify(purchase.product, purchase.token);
      this.metrics.count(`purchase_${purchase.store}_verified`);
    } catch (e) {
      const outcome = e instanceof PurchasePending ? 'pending' : e instanceof PurchaseRefused ? 'refused' : 'error';
      this.metrics.count(`purchase_${purchase.store}_${outcome}`);
      if (e instanceof PurchasePending) throw new ConflictException({ statusCode: 409, message: e.message, purchasePending: true } satisfies PurchasePendingResponse);
      // A refunded Google purchase the device still shows as owned: consumed, so the account can buy it again, and
      // revoked in the family it unlocks. The hourly `voidedpurchases` check does the same, but Google never lists
      // refunds of license testers' orders there (seen 2026-11-24 and 2026-12-02).
      if (e instanceof PurchaseCancelled && this.google) {
        await this.google.consume(purchase.product, purchase.token).catch((c: unknown) => logError('Couldn’t consume a cancelled purchase', c));
        await this.setRevoked([googlePurchaseId(purchase.token)], true);
      }
      if (e instanceof PurchaseRefused) throw new ForbiddenException(e.message);
      throw e;
    }

    const now = Date.now();
    const outcome = await familyTransaction(this.db, auth.familyId, async (tx): Promise<{ movedFrom?: string; lowered?: boolean; inUse?: number } | null> => {
      // Locked: two families moving it at once lock different family rows, and both would see it unmoved.
      const [existing] = await tx.select().from(schema.purchases).where(eq(schema.purchases.id, verified.id)).for('update');
      if (existing?.revoked) throw new ForbiddenException('This purchase was refunded');
      if (existing && existing.kind !== kind) throw new BadRequestException('This purchase is for another product');
      if (!existing) {
        await tx.insert(schema.purchases).values({ id: verified.id, store: purchase.store, kind, deviceId: auth.deviceId, familyId: auth.familyId });
        return null;
      }
      if (existing.familyId === auth.familyId) return null;
      const movableAt = existing.movedAt ? existing.movedAt.getTime() + MOVE_INTERVAL_MS : 0;
      if (!purchase.move || now < movableAt) return { inUse: movableAt };
      const before = await this.entitlements.tier(existing.familyId, tx);
      await tx.update(schema.purchases).set({ familyId: auth.familyId, deviceId: auth.deviceId, movedAt: new Date(now) }).where(eq(schema.purchases.id, verified.id));
      return { movedFrom: existing.familyId, lowered: DEVICE_LIMITS[await this.entitlements.tier(existing.familyId, tx)] < DEVICE_LIMITS[before] };
    });
    // The family it left may have fewer devices now: those over its limit get their 48 hours from here. After the
    // transaction: locking that family's row in it, while holding the purchase's, could deadlock with that family
    // sending the purchase at the same time (its row first, then the purchase's).
    if (outcome?.lowered) await this.db.update(schema.families).set({ limitLoweredAt: new Date(now) }).where(eq(schema.families.id, outcome.movedFrom!));

    // Stored first, so a failure here only means the store is told again next time. Finished even when it stays in
    // the other family: it's a real, recorded purchase, and Google refunds one left unacknowledged.
    await store.finish(purchase.product, purchase.token).catch((e: unknown) => logError('Couldn’t finish a purchase with the store', e));
    if (outcome?.inUse !== undefined) {
      const body: PurchaseInUseResponse = {
        statusCode: 409,
        message: 'This purchase unlocks another family',
        purchaseInUse: true,
        ...(outcome.inUse > now ? { movableAt: outcome.inUse } : {}),
      };
      throw new ConflictException(body);
    }
    this.live.publish(auth.familyId, { type: 'entitlement' });
    if (outcome?.movedFrom) this.live.publish(outcome.movedFrom, { type: 'entitlement' });
    return this.entitlements.forDevice(auth.familyId, auth.deviceId);
  }

  /**
   * Marks purchases refunded (or no longer), and tells the families affected. A refund that lowers a family's limit
   * gives the devices over it 48 hours from now.
   */
  async setRevoked(ids: string[], revoked: boolean) {
    if (!ids.length) return [];
    const changed = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.purchases)
        .set({ revoked })
        .where(and(inArray(schema.purchases.id, ids), eq(schema.purchases.revoked, !revoked)))
        .returning({ id: schema.purchases.id, kind: schema.purchases.kind, familyId: schema.purchases.familyId });
      const families = [...new Set(rows.map((c) => c.familyId))];
      if (revoked && families.length) await tx.update(schema.families).set({ limitLoweredAt: new Date() }).where(inArray(schema.families.id, families));
      return rows;
    });
    for (const familyId of new Set(changed.map((c) => c.familyId))) this.live.publish(familyId, { type: 'entitlement' });
    return changed;
  }

  /**
   * Hourly (Housekeeping): Google has no push for refunds without Pub/Sub, so it's asked. Each refunded purchase is
   * consumed too, so the buyer's account can buy it again (Play keeps a refunded one-time product "owned").
   */
  async checkVoided(now = Date.now()) {
    if (!this.google || this.config.mode !== 'hosted') return 0;
    // Google refuses a start more than 30 days back, judged when the request arrives: an hour inside it, or the first
    // check after a start would be refused every hour.
    const since = this.voidedCheckedAt ? this.voidedCheckedAt - 60 * 60 * 1000 : now - VOIDED_WINDOW_MS + 60 * 60 * 1000;
    const voided = await this.google.voidedSince(since);
    this.voidedCheckedAt = now;
    const changed = await this.setRevoked(
      voided.map((v) => v.id),
      true,
    );
    // Google names no product: ours from the row, else (its family deleted since) each product in turn.
    const kinds = new Map(changed.map((c) => [c.id, c.kind]));
    for (const v of voided) {
      const kind = kinds.get(v.id);
      const products = kind ? [PRODUCTS[kind]] : Object.values(PRODUCTS);
      for (const product of products) await this.google.consume(product, v.token).catch((e: unknown) => logError('Couldn’t consume a refunded purchase', e));
    }
    return changed.length;
  }

  /**
   * `admin.js refund`: pays a Google order back (unless it already was), then takes the purchase from its family and
   * consumes it. Google doesn't list every refund as voided (one made in Play Console on 2026-12-25 wasn't), so the
   * hourly check alone would leave the family with what it no longer paid for. Safe to run again.
   */
  async refundGoogleOrder(orderId: string): Promise<{ paidBack: boolean; families: string[] }> {
    if (!this.google || this.config.mode !== 'hosted') throw new PurchaseRefused('Google Play isn’t set up on this server');
    const order = await this.google.order(orderId);
    const product = order.lineItems?.[0]?.productId;
    if (!order.purchaseToken || !product || !productKind(product)) throw new PurchaseRefused('This order isn’t for Subby Sync');
    const paidBack = order.state === 'PROCESSED';
    if (paidBack) await this.google.refund(orderId);
    else if (order.state !== 'REFUNDED' && order.state !== 'CANCELED') throw new PurchaseRefused(`This order can't be refunded here: Google says ${order.state ?? 'nothing about its state'}`);
    // Only what Google itself calls cancelled is taken away.
    const cancelled = await this.google.verify(product, order.purchaseToken).then(
      () => false,
      (e: unknown) => {
        if (e instanceof PurchaseCancelled) return true;
        throw e;
      },
    );
    if (!cancelled) throw new PurchaseRefused('The order is paid back, but Google still calls the purchase valid. Run this again in a few minutes');
    const changed = await this.setRevoked([googlePurchaseId(order.purchaseToken)], true);
    await this.google.consume(product, order.purchaseToken);
    return { paidBack, families: changed.map((c) => c.familyId) };
  }

  /** App Store Server Notifications V2 (set as the server URL in App Store Connect). */
  async appleNotification(signedPayload: string) {
    if (!this.apple || this.config.mode !== 'hosted') return;
    let change;
    try {
      change = this.apple.notification(signedPayload);
    } catch (e) {
      if (e instanceof PurchaseRefused) throw new BadRequestException(e.message);
      throw e;
    }
    if (change) await this.setRevoked([change.id], change.revoked);
  }

}

@Controller('v1')
export class PurchasesController {
  constructor(
    @Inject(PurchasesService) private readonly purchases: PurchasesService,
    @Inject(Entitlements) private readonly entitlements: Entitlements,
  ) {}

  @Get('entitlement')
  @UseGuards(DeviceGuard)
  entitlement(@Auth() auth: AuthContext) {
    return this.entitlements.forDevice(auth.familyId, auth.deviceId);
  }

  @Post('purchases')
  @HttpCode(200)
  @UseGuards(DeviceGuard)
  record(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.purchases.record(auth, parse(PurchaseSchema, body));
  }

  /** TEST_PURCHASES=1 only: refunds a test purchase, to try what a refund does to the app. */
  @Post('purchases/test/refund')
  @HttpCode(200)
  @UseGuards(DeviceGuard)
  async testRefund(@Auth() auth: AuthContext, @Body() body: unknown) {
    if (!this.purchases.test) throw new NotFoundException();
    const { token } = parse(z.object({ token: z.string().min(1).max(200) }), body);
    await this.purchases.setRevoked([testPurchaseId(token)], true);
    return this.entitlements.forDevice(auth.familyId, auth.deviceId);
  }

  /** Apple calls this; the payload is signed by Apple, so no auth. */
  @Post('purchases/apple/notifications')
  @HttpCode(200)
  async apple(@Body() body: unknown) {
    const { signedPayload } = parse(z.object({ signedPayload: z.string().min(1).max(64 * 1024) }), body);
    await this.purchases.appleNotification(signedPayload);
    return {};
  }
}
