import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PRODUCTS } from '@subby/shared/sync';
import { fakeNativeModule } from '../../test/fakeNative';

// The store (expo-iap) is `require`d lazily, past vi.mock: a fake goes into the require cache instead.
type Listener<T> = (value: T) => void;
const iap = {
  ErrorCode: { UserCancelled: 'user-cancelled', Pending: 'pending', DeferredPayment: 'deferred', AlreadyOwned: 'already-owned' },
  connects: true,
  initConnection: vi.fn(async () => {
    if (!iap.connects) throw new Error('no Play Store');
    return true;
  }),
  fetchProducts: vi.fn(async () => [
    { id: PRODUCTS.backup, displayPrice: '€7,99' },
    { id: PRODUCTS.family, displayPrice: '€14,99' },
    { id: PRODUCTS.upgrade, displayPrice: '€6,99' },
    { id: 'something_else', displayPrice: '€1' },
  ]),
  updated: [] as Listener<object>[],
  failed: [] as Listener<{ code: string; message: string }>[],
  purchaseUpdatedListener: (l: Listener<object>) => (iap.updated.push(l), { remove: () => (iap.updated = iap.updated.filter((x) => x !== l)) }),
  purchaseErrorListener: (l: Listener<{ code: string; message: string }>) => (iap.failed.push(l), { remove: () => (iap.failed = iap.failed.filter((x) => x !== l)) }),
  requestPurchase: vi.fn(async (_: object) => {}),
  finishTransaction: vi.fn(async (_: object) => {}),
  restorePurchases: vi.fn(async () => {}),
  available: [] as object[],
  getAvailablePurchases: vi.fn(async () => iap.available),
  pendingIOS: [] as object[],
  getPendingTransactionsIOS: vi.fn(async () => iap.pendingIOS),
  beginRefundRequestIOS: vi.fn(async (_: string) => {}),
};
fakeNativeModule(new URL('./store.ts', import.meta.url), 'expo-iap', iap);

const platform = vi.hoisted(() => ({ OS: 'android' as 'android' | 'ios' }));
vi.mock('react-native', () => ({ Platform: platform }));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));

const store = await import('./store');

const DEVICE = '01a1aff5-1af5-7274-9206-34904232e045';
const bought = (extra: object = {}) => ({ productId: PRODUCTS.family, purchaseState: 'purchased', purchaseToken: 'tok', ...extra });

beforeEach(() => {
  platform.OS = 'android';
  iap.available = [];
  iap.pendingIOS = [];
  vi.clearAllMocks();
});

describe('connecting', () => {
  it('sells nothing without a store, and tries again next time', async () => {
    iap.connects = false;
    expect(await store.storePrices()).toEqual({});
    await expect(store.purchase('family', DEVICE)).rejects.toThrow();
    iap.connects = true;
    expect(await store.storePrices()).toEqual({ backup: '€7,99', family: '€14,99', upgrade: '€6,99' });
    // Only Subby Family is sold: the store is asked for it alone.
    expect(iap.fetchProducts).toHaveBeenLastCalledWith({ skus: [PRODUCTS.family], type: 'in-app' });
    iap.initConnection.mockClear();
    await store.storePrices();
    expect(iap.initConnection).not.toHaveBeenCalled(); // connected, then kept
  });
});

describe('purchase', () => {
  it('buys with the device id in the purchase and waits for the store', async () => {
    const bought = store.purchase('upgrade', DEVICE);
    await vi.waitFor(() => expect(iap.requestPurchase).toHaveBeenCalled());
    expect(iap.requestPurchase.mock.calls[0]?.[0]).toMatchObject({
      request: { google: { skus: [PRODUCTS.upgrade], obfuscatedAccountId: DEVICE }, apple: { sku: PRODUCTS.upgrade, appAccountToken: DEVICE } },
    });
    // Another product's update (an earlier purchase finishing) isn't this one.
    for (const l of [...iap.updated]) l({ productId: PRODUCTS.backup, purchaseState: 'purchased', purchaseToken: 'other' });
    for (const l of [...iap.updated]) l({ productId: PRODUCTS.upgrade, purchaseState: 'purchased', purchaseToken: 'mine' });
    expect(await bought).toMatchObject({ purchaseToken: 'mine' });
    expect(iap.updated).toEqual([]); // listeners removed
    expect(iap.failed).toEqual([]);
  });

  it.each([
    ['cancelled', { code: 'user-cancelled' }, store.PurchaseCancelled],
    ['paid later', { code: 'deferred' }, store.PurchasePending],
    ['already owned', { code: 'already-owned' }, store.AlreadyOwned],
  ])('says when the purchase was %s', async (_, error, kind) => {
    const buying = store.purchase('family', DEVICE);
    await vi.waitFor(() => expect(iap.failed.length).toBe(1));
    for (const l of [...iap.failed]) l({ message: 'store says no', ...error });
    await expect(buying).rejects.toBeInstanceOf(kind);
  });

  it('waits for a pending payment, and refuses a purchase without a token', async () => {
    const pending = store.purchase('family', DEVICE);
    await vi.waitFor(() => expect(iap.updated.length).toBe(1));
    for (const l of [...iap.updated]) l({ productId: PRODUCTS.family, purchaseState: 'pending' });
    await expect(pending).rejects.toBeInstanceOf(store.PurchasePending);

    const tokenless = store.purchase('family', DEVICE);
    await vi.waitFor(() => expect(iap.updated.length).toBe(1));
    for (const l of [...iap.updated]) l({ productId: PRODUCTS.family, purchaseState: 'purchased' });
    await expect(tokenless).rejects.toThrow();
  });
});

describe('finish', () => {
  it('finishes StoreKit transactions on the device (never consumable); Google is done by the server', async () => {
    await store.finish(bought() as never);
    expect(iap.finishTransaction).not.toHaveBeenCalled();
    platform.OS = 'ios';
    await store.finish(bought() as never);
    expect(iap.finishTransaction).toHaveBeenCalledWith({ purchase: bought(), isConsumable: false });
    expect(store.storeName()).toBe('apple');
  });
});

describe('ownedPurchases', () => {
  it("finds the account's purchases of our products; quietly on iOS without asking the store to sync first", async () => {
    iap.available = [
      bought({ purchaseState: 'pending' }),
      { productId: 'sync_unlock', purchaseState: 'purchased', purchaseToken: 'old' },
      { productId: PRODUCTS.backup, purchaseState: 'purchased', purchaseToken: 'b' },
      bought(),
    ];
    expect((await store.ownedPurchases({ quiet: true })).map((o) => [o.kind, o.purchase.purchaseToken])).toEqual([
      ['backup', 'b'],
      ['family', 'tok'],
    ]);
    expect(iap.restorePurchases).toHaveBeenCalledTimes(1); // Android always asks Play first
    platform.OS = 'ios';
    await store.ownedPurchases({ quiet: true });
    expect(iap.restorePurchases).toHaveBeenCalledTimes(1);
    await store.ownedPurchases();
    expect(iap.restorePurchases).toHaveBeenCalledTimes(2);
  });
});

describe('unsentPurchases', () => {
  it('Android: every unacknowledged purchase of ours, never an acknowledged or unpaid one', async () => {
    iap.available = [
      bought({ purchaseToken: 'new', isAcknowledgedAndroid: false }),
      bought({ purchaseToken: 'old', isAcknowledgedAndroid: true }),
      { productId: PRODUCTS.upgrade, purchaseState: 'purchased', purchaseToken: 'upgrade', isAcknowledgedAndroid: false },
      { productId: PRODUCTS.backup, purchaseState: 'pending', purchaseToken: 'unpaid', isAcknowledgedAndroid: false },
      { productId: 'sync_slot', purchaseState: 'purchased', purchaseToken: 'old-slot', isAcknowledgedAndroid: false },
    ];
    const unsent = await store.unsentPurchases(DEVICE);
    expect(unsent.map((u) => [u.kind, u.purchase.purchaseToken])).toEqual([['family', 'new'], ['upgrade', 'upgrade']]);
  });

  it('iOS: unfinished transactions bought on this device only', async () => {
    platform.OS = 'ios';
    iap.pendingIOS = [
      { productId: PRODUCTS.family, purchaseToken: 'mine', appAccountToken: DEVICE.toUpperCase() },
      { productId: PRODUCTS.family, purchaseToken: 'partner', appAccountToken: 'another-device' },
      { productId: 'unknown', purchaseToken: 'x', appAccountToken: DEVICE },
    ];
    expect((await store.unsentPurchases(DEVICE)).map((u) => u.purchase.purchaseToken)).toEqual(['mine']);
  });
});

describe('sandbox refunds', () => {
  it("offers Apple's refund sheet only for a sandbox purchase on iOS", async () => {
    expect(await store.sandboxPurchase()).toBe(null); // Android
    platform.OS = 'ios';
    iap.available = [bought({ environmentIOS: 'Production' })];
    expect(await store.sandboxPurchase()).toBe(null);
    await expect(store.requestSandboxRefund()).rejects.toThrow();
    iap.available = [{ productId: PRODUCTS.backup, purchaseState: 'purchased', purchaseToken: 'b', environmentIOS: 'Sandbox' }];
    await store.requestSandboxRefund();
    expect(iap.beginRefundRequestIOS).toHaveBeenCalledWith(PRODUCTS.backup);
  });
});
