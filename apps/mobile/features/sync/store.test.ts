import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PRODUCTS } from '@subby/shared/sync';
import { fakeNativeModule } from '../../test/fakeNative';

// expo-iap's own codes and the helper that reads any spelling of them (plain JS, no native module).
const { ErrorCode } = await import('expo-iap/build/types');
const { ErrorCodeUtils } = await import('expo-iap/build/utils/errorMapping');

// The store (expo-iap) is `require`d lazily, past vi.mock: a fake goes into the require cache instead.
type Listener<T> = (value: T) => void;
type StoreError = { code: string; message: string; productId?: string; productIds?: string[] };
const iap = {
  ErrorCode,
  ErrorCodeUtils,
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
  failed: [] as Listener<StoreError>[],
  purchaseUpdatedListener: (l: Listener<object>) => (iap.updated.push(l), { remove: () => (iap.updated = iap.updated.filter((x) => x !== l)) }),
  purchaseErrorListener: (l: Listener<StoreError>) => (iap.failed.push(l), { remove: () => (iap.failed = iap.failed.filter((x) => x !== l)) }),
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
const appState = vi.hoisted(() => {
  const listeners: ((state: string) => void)[] = [];
  return {
    listeners,
    addEventListener: (_: string, l: (state: string) => void) => {
      listeners.push(l);
      return { remove: () => listeners.includes(l) && listeners.splice(listeners.indexOf(l), 1) };
    },
    emit: (state: string) => [...listeners].forEach((l) => l(state)),
  };
});
vi.mock('react-native', () => ({ Platform: platform, AppState: appState }));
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
    ['paid later', { code: 'deferred-payment' }, store.PurchasePending],
    ['already owned', { code: 'already-owned' }, store.AlreadyOwned],
  ])('says when the purchase was %s', async (_, error, kind) => {
    const buying = store.purchase('family', DEVICE);
    await vi.waitFor(() => expect(iap.failed.length).toBe(1));
    for (const l of [...iap.failed]) l({ message: 'store says no', ...error });
    await expect(buying).rejects.toBeInstanceOf(kind);
  });

  it("isn't failed by another product's error, only by its own or one naming none", async () => {
    const buying = store.purchase('family', DEVICE);
    await vi.waitFor(() => expect(iap.failed.length).toBe(1));
    for (const l of [...iap.failed]) l({ code: 'user-cancelled', message: 'no', productId: PRODUCTS.backup });
    for (const l of [...iap.failed]) l({ code: 'user-cancelled', message: 'no', productIds: [PRODUCTS.upgrade] });
    expect(iap.failed.length).toBe(1); // still waiting
    for (const l of [...iap.failed]) l({ code: 'user-cancelled', message: 'no', productIds: [PRODUCTS.family] });
    await expect(buying).rejects.toBeInstanceOf(store.PurchaseCancelled);
  });

  it.each([
    ['a cancel (iOS, also of the Apple sign-in)', { code: 'user-cancelled' }, store.PurchaseCancelled],
    ['a cancel in an older spelling', { code: 'E_USER_CANCELLED' }, store.PurchaseCancelled],
    ['already owned', { code: 'E_ALREADY_OWNED' }, store.AlreadyOwned],
  ])('reads %s from a rejected request too', async (_, error, kind) => {
    iap.requestPurchase.mockRejectedValueOnce(Object.assign(new Error('User cancelled the purchase flow'), error));
    await expect(store.purchase('family', DEVICE)).rejects.toBeInstanceOf(kind);
    expect(iap.updated).toEqual([]);
  });

  it('passes any other error on with its message', async () => {
    iap.requestPurchase.mockRejectedValueOnce(Object.assign(new Error('Billing is unavailable'), { code: 'billing-unavailable' }));
    await expect(store.purchase('family', DEVICE)).rejects.toThrow('Billing is unavailable');
    iap.requestPurchase.mockRejectedValueOnce({ message: 'not an Error' });
    await expect(store.purchase('family', DEVICE)).rejects.toThrow('not an Error');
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

  describe('a sheet that closes without an answer', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      return () => vi.useRealTimers();
    });
    const answer = (p: object) => [...iap.updated].forEach((l) => l(p));

    it('stops waiting a while after the app is back in front, and sends a purchase that comes through later', async () => {
      const onLate = vi.fn();
      const buying = store.purchase('family', DEVICE, onLate);
      const outcome = buying.then(
        () => 'bought',
        (e: unknown) => e,
      );
      await vi.advanceTimersByTimeAsync(0);
      appState.emit('inactive'); // the sheet (iOS)
      appState.emit('active'); // gone, with no answer
      await vi.advanceTimersByTimeAsync(store.ANSWER_GRACE_MS);
      expect(await outcome).toBeInstanceOf(store.PurchaseCancelled);
      expect(iap.failed).toEqual([]);
      expect(appState.listeners).toEqual([]);

      // StoreKit answers after all: the purchase goes to `onLate`, once; another product's update doesn't.
      answer(bought({ productId: PRODUCTS.backup }));
      answer(bought({ purchaseToken: 'late' }));
      answer(bought({ purchaseToken: 'again' }));
      expect(onLate.mock.calls).toEqual([[bought({ purchaseToken: 'late' })]]);
      expect(iap.updated).toEqual([]);
    });

    it('keeps waiting while the sheet is open, and for an answer that comes soon after', async () => {
      const buying = store.purchase('family', DEVICE);
      let settled = false;
      void buying.then(
        () => (settled = true),
        () => (settled = true),
      );
      await vi.advanceTimersByTimeAsync(0);
      // Still in front (the sheet hasn't opened yet): no deadline.
      appState.emit('active');
      await vi.advanceTimersByTimeAsync(store.ANSWER_GRACE_MS * 2);
      expect(settled).toBe(false);
      // Play's sheet (Android), a bank app in between: back in front, then away again.
      appState.emit('background');
      appState.emit('active');
      await vi.advanceTimersByTimeAsync(store.ANSWER_GRACE_MS - 1);
      appState.emit('background');
      await vi.advanceTimersByTimeAsync(store.ANSWER_GRACE_MS * 2);
      expect(settled).toBe(false);
      appState.emit('active');
      await vi.advanceTimersByTimeAsync(store.ANSWER_GRACE_MS / 2);
      answer(bought({ purchaseToken: 'paid' }));
      expect(await buying).toMatchObject({ purchaseToken: 'paid' });
      expect(appState.listeners).toEqual([]);
      expect(iap.updated).toEqual([]);
    });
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

  it("says so when the store couldn't be asked, instead of finding nothing; a cancelled sign-in stays quiet", async () => {
    platform.OS = 'ios';
    iap.available = [];
    iap.restorePurchases.mockRejectedValueOnce(new Error('Unable to Complete Request'));
    await expect(store.ownedPurchases()).rejects.toThrow(/couldn't check your purchases/);
    iap.restorePurchases.mockRejectedValueOnce({ code: 'user-cancelled' });
    await expect(store.ownedPurchases()).rejects.toBeInstanceOf(store.PurchaseCancelled);
    // What the phone already knows still counts.
    iap.available = [bought()];
    iap.restorePurchases.mockRejectedValueOnce(new Error('Unable to Complete Request'));
    expect(await store.ownedPurchases()).toHaveLength(1);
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
