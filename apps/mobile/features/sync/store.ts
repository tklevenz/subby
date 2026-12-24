import { AppState, Platform } from 'react-native';
import { t } from '@subby/shared/i18n';
import { PRODUCTS, productKind, type ProductKind } from '@subby/shared/sync';
import type * as ExpoIap from 'expo-iap';
import type { Purchase, PurchaseAndroid, PurchaseIOS } from 'expo-iap';
import { optionalModule } from '../optionalModule';

/**
 * Google Play and the App Store, through expo-iap (LAUNCH.md A3, P4). Every product is non-consumable and unlocks the
 * family it's sent from. The server checks each purchase with the store and, on Google, acknowledges it itself;
 * StoreKit purchases are finished here, after the server took them. Not in Expo Go. (Sideloaded and Xcode builds buy with test accounts: Play license testers,
 * App Store sandbox.)
 */
let module: typeof ExpoIap | null | undefined;
const iap = () => (module === undefined ? (module = optionalModule(() => require('expo-iap') as typeof ExpoIap, 'expo-go')) : module);

export const storeName = (): 'google' | 'apple' => (Platform.OS === 'ios' ? 'apple' : 'google');

/** The person closed the store's sheet: nothing to report. */
export class PurchaseCancelled extends Error {}

/** Paid with something that settles later (cash at a shop, a bank transfer): the purchase is sent once it's through. */
export class PurchasePending extends Error {
  constructor() {
    super(t('access.pending'));
  }
}

/** The account already has this product (bought before, in this family or another): restore it instead. */
export class AlreadyOwned extends Error {}

let connecting: Promise<boolean> | null = null;
function connect(): Promise<boolean> {
  const m = iap();
  if (!m) return Promise.resolve(false);
  // A failed connection (no Play Store, a sideloaded build) is tried again next time.
  connecting ??= m.initConnection().then(Boolean, () => {
    connecting = null;
    return false;
  });
  return connecting;
}

/**
 * The store's price for what the app sells, in the account's currency. Empty where buying doesn't work. Only Subby
 * Family is sold (decided 2026-11-30); Backup and the upgrade are still restored and checked, never offered.
 */
export async function storePrices(): Promise<Partial<Record<ProductKind, string>>> {
  if (!(await connect())) return {};
  const products = (await iap()!.fetchProducts({ skus: [PRODUCTS.family], type: 'in-app' })) as { id: string; displayPrice: string }[] | null;
  const prices: Partial<Record<ProductKind, string>> = {};
  for (const p of products ?? []) {
    const kind = productKind(p.id);
    if (kind) prices[kind] = p.displayPrice;
  }
  return prices;
}

/** How long the app still waits for the store's answer once it's back in front with the sheet gone. */
export const ANSWER_GRACE_MS = 15_000;

/**
 * Opens the store's purchase sheet for `kind` and waits for the outcome. The device id goes into the purchase
 * (Google's obfuscated account id, Apple's app account token: both take a UUID), so an unsent one is found again
 * on the device that bought it (`unsentPurchases`).
 *
 * A sheet can close without any answer (an Apple sign-in or account check given up halfway, 2026-12-01): then the
 * buttons stayed disabled until the app restarted. Once the app is back in front, it waits `ANSWER_GRACE_MS` more,
 * then stops as if cancelled. A purchase that still comes through after that goes to `onLate` (and, if that's
 * missed, the next foreground run sends it as unsent).
 */
export async function purchase(kind: ProductKind, deviceId: string, onLate?: (p: Purchase) => void): Promise<Purchase> {
  if (!(await connect())) throw new Error(t('access.storeUnavailable'));
  const m = iap()!;
  const sku = PRODUCTS[kind];
  return new Promise<Purchase>((resolve, reject) => {
    let left = false;
    let gaveUp = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      updated.remove();
      failed.remove();
      appState.remove();
      clearTimeout(timer);
    };
    const updated = m.purchaseUpdatedListener((p) => {
      if (p.productId !== sku) return;
      if (gaveUp) {
        updated.remove();
        if (p.purchaseState === 'purchased' && p.purchaseToken) onLate?.(p);
        return;
      }
      done();
      if (p.purchaseState === 'pending') reject(new PurchasePending());
      else if (!p.purchaseToken) reject(new Error(t('access.storeUnavailable')));
      else resolve(p);
    });
    // The sheet puts the app in the background (Android) or makes it inactive (iOS) while it's open.
    const appState = AppState.addEventListener('change', (state) => {
      clearTimeout(timer);
      if (state !== 'active') {
        left = true;
        return;
      }
      if (!left) return;
      timer = setTimeout(() => {
        gaveUp = true;
        failed.remove();
        appState.remove();
        reject(new PurchaseCancelled());
      }, ANSWER_GRACE_MS);
    });
    const failed = m.purchaseErrorListener((e) => {
      // Another product's error (another purchase flow) isn't this one's; an error naming no product may be.
      const products = [e.productId, ...(e.productIds ?? [])].filter((id): id is string => !!id);
      if (products.length && !products.includes(sku)) return;
      done();
      reject(storeError(m, e));
    });
    m.requestPurchase({
      type: 'in-app',
      request: { google: { skus: [sku], obfuscatedAccountId: deviceId }, apple: { sku, appAccountToken: deviceId } },
    }).catch((e: unknown) => {
      done();
      reject(storeError(m, e));
    });
  });
}

/**
 * The store's error as ours. On iOS a cancel (also of the Apple sign-in) rejects the request itself instead of
 * reaching the error listener, so both go through here; expo-iap's helper reads any spelling of the code.
 */
function storeError(m: typeof ExpoIap, e: unknown): Error {
  const raw = e !== null && typeof e === 'object' && 'code' in e ? (e as { code: unknown }).code : undefined;
  const code = m.ErrorCodeUtils.fromPlatformCode(typeof raw === 'string' || typeof raw === 'number' ? raw : undefined, Platform.OS === 'ios' ? 'ios' : 'android');
  if (code === m.ErrorCode.UserCancelled) return new PurchaseCancelled();
  if (code === m.ErrorCode.Pending || code === m.ErrorCode.DeferredPayment) return new PurchasePending();
  if (code === m.ErrorCode.AlreadyOwned) return new AlreadyOwned();
  if (e instanceof Error) return e;
  const message = e !== null && typeof e === 'object' && 'message' in e ? (e as { message: unknown }).message : e;
  return new Error(String(message));
}

/** After the server took it: StoreKit needs the transaction finished on the device (Google's is done by the server). */
export async function finish(p: Purchase) {
  if (Platform.OS === 'ios') await iap()!.finishTransaction({ purchase: p, isConsumable: false });
}

/**
 * This store account's purchases of our products (for Restore). `quiet`: on iOS, without asking the store to sync
 * first, which can ask for the Apple ID password (only for a check nobody asked for). Android always asks Play
 * first: without it, the quiet check after a rejoin found no unlock that Restore then found.
 *
 * Nothing found after that sync failed isn't "no purchase": Apple's `AppStore.sync()` can fail right after the
 * sign-in (seen in the sandbox, 2026-12-03), and a reinstalled app knows no purchases until it worked.
 */
export async function ownedPurchases({ quiet = false } = {}): Promise<{ purchase: Purchase; kind: ProductKind }[]> {
  if (!(await connect())) throw new Error(t('access.storeUnavailable'));
  const m = iap()!;
  let failed: unknown;
  if (!quiet || Platform.OS === 'android') await m.restorePurchases().catch((e: unknown) => (failed = e));
  const owned: { purchase: Purchase; kind: ProductKind }[] = [];
  for (const p of await m.getAvailablePurchases()) {
    const kind = productKind(p.productId);
    if (kind && p.purchaseState === 'purchased' && p.purchaseToken) owned.push({ purchase: p, kind });
  }
  if (!owned.length && failed !== undefined) {
    const e = storeError(m, failed);
    throw e instanceof PurchaseCancelled ? e : new Error(t('access.restoreFailed'));
  }
  return owned;
}

/**
 * iOS: this Apple account's product bought in Apple's sandbox (Xcode and TestFlight builds with a sandbox
 * account), never in the App Store. Only then may the app offer Apple's refund sheet: refunds are for testing that
 * a refund reaches the server; real customers ask Apple. Reads StoreKit's local entitlements, no sign-in prompt.
 */
export async function sandboxPurchase(): Promise<ProductKind | null> {
  if (Platform.OS !== 'ios' || !(await connect())) return null;
  const owned = (await iap()!.getAvailablePurchases()) as PurchaseIOS[];
  const sandbox = owned.find((p) => productKind(p.productId) && p.environmentIOS?.toLowerCase() === 'sandbox');
  return sandbox ? productKind(sandbox.productId) : null;
}

/** iOS sandbox only (see `sandboxPurchase`): Apple's refund sheet for this account's purchase. */
export async function requestSandboxRefund(): Promise<void> {
  const kind = await sandboxPurchase();
  if (!kind) throw new Error(t('access.storeUnavailable'));
  await iap()!.beginRefundRequestIOS(PRODUCTS[kind]);
}

/**
 * Purchases that were paid but never reached the server (the app closed, or the network dropped, in between), so
 * each sync run sends them.
 * - Android: any not yet acknowledged (Google refunds them after three days): the server never took it, or its
 *   finish failed. An acknowledged one is left alone: the server has it, and sending it from another family's
 *   device would only ask to move it.
 * - iOS: StoreKit's unfinished transactions bought on this device (its app account token). The queue belongs to
 *   the Apple account, so another device's unfinished one stays with that device.
 */
export async function unsentPurchases(deviceId: string): Promise<{ purchase: Purchase; kind: ProductKind }[]> {
  if (!(await connect())) return [];
  const unsent: { purchase: Purchase; kind: ProductKind }[] = [];
  if (Platform.OS === 'ios') {
    for (const p of await iap()!.getPendingTransactionsIOS()) {
      const kind = productKind(p.productId);
      if (kind && p.purchaseToken && p.appAccountToken?.toLowerCase() === deviceId.toLowerCase()) unsent.push({ purchase: p, kind });
    }
    return unsent;
  }
  const owned = await iap()!.getAvailablePurchases();
  for (const p of owned as PurchaseAndroid[]) {
    const kind = productKind(p.productId);
    if (kind && p.purchaseState === 'purchased' && p.purchaseToken && !p.isAcknowledgedAndroid) unsent.push({ purchase: p, kind });
  }
  return unsent;
}
