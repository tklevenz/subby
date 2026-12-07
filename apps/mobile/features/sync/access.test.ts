// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRODUCTS, type EntitlementResponse, type SyncAccess } from '@subby/shared/sync';

// React Native's build flag, read by api.ts when it loads.
vi.hoisted(() => Object.assign(globalThis, { __DEV__: false }));
const appState = vi.hoisted(() => ({ currentState: 'active' }));
vi.mock('react-native', () => ({ AppState: appState, Platform: { OS: 'android' } }));
vi.mock('expo/fetch', () => ({ fetch: globalThis.fetch }));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'r4nd0m' }));
const server = vi.hoisted(() => ({ testPurchases: false }));
vi.mock('./api', async (importActual) => ({
  ...(await importActual<typeof import('./api')>()),
  checkServer: async () => ({ testPurchases: server.testPurchases }),
}));
// The device's store (Play / App Store), as `store.ts` presents it.
const PRICES = { backup: '€7,99', family: '€14,99', upgrade: '€6,99' };
const store = vi.hoisted(() => ({
  storePrices: vi.fn(async () => ({ backup: '€7,99', family: '€14,99', upgrade: '€6,99' })),
  purchase: vi.fn(async (kind: string, _deviceId: string, _onLate?: (p: object) => void) => ({ productId: kind, purchaseToken: `bought-${kind}` })),
  finish: vi.fn(async (_p: object) => {}),
  ownedPurchases: vi.fn(async (_opts?: object) => [{ kind: 'family', purchase: { productId: 'sync_family', purchaseToken: 'owned' } }] as { kind: string; purchase: object }[]),
  unsentPurchases: vi.fn(async (_deviceId: string) => [] as { purchase: object; kind: string }[]),
  storeName: () => 'google',
}));
vi.mock('./store', async (importActual) => ({ ...(await importActual<typeof import('./store')>()), ...store }));

const { SyncHttpError, OFFICIAL_SERVER } = await import('./api');
const { AlreadyOwned, PurchaseCancelled, PurchasePending } = await import('./store');
const access = await import('./access');
const { useAccessStore } = access;

const entitlement = (a: SyncAccess, extra: Partial<EntitlementResponse> = {}): EntitlementResponse => ({
  access: a, tier: a === 'paid' ? 'family' : 'none', deviceLimit: null, trialEndsAt: null, trialStartsOnJoin: false, graceEndsAt: null,
  devices: [], photoBytes: 0, photoLimit: null, inactiveDays: null, ...extra,
});

type Handler = (method: string, path: string, body?: Record<string, unknown>) => unknown;
/** A signed-in session with a server answering through `handler` (throw a SyncHttpError to refuse). */
function session(handler: Handler, url = OFFICIAL_SERVER) {
  const request = vi.fn(async (method: string, path: string, body?: Record<string, unknown>) => handler(method, path, body));
  return { server: url, deviceId: 'dev-1', request } as unknown as import('./api').SyncSession & { request: typeof request };
}
/** A server where this device has `a`, and where every purchase makes the family Family. */
const hosted = (a: SyncAccess, url = OFFICIAL_SERVER) =>
  session((method, path) => {
    if (path === '/v1/entitlement') return entitlement(a);
    if (method === 'POST' && path.startsWith('/v1/purchases')) return entitlement('paid');
    throw new SyncHttpError(404, 'Not found');
  }, url);
const purchases = (api: ReturnType<typeof session>) => api.request.mock.calls.filter(([m, p]) => m === 'POST' && p === '/v1/purchases').map(([, , body]) => body);
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.clearAllMocks();
  appState.currentState = 'active';
  server.testPurchases = false;
  useAccessStore.setState({ entitlement: null, testPurchases: false, pretend: null, testTokens: [], prices: null });
});

describe('canWrite', () => {
  it('lets a device push unless the server says read-only (unknown counts as yes)', () => {
    expect(access.canWrite()).toBe(true);
    useAccessStore.setState({ entitlement: entitlement('readOnly') });
    expect(access.canWrite()).toBe(false);
    useAccessStore.setState({ entitlement: entitlement('grace') });
    expect(access.canWrite()).toBe(true);
  });
});

describe('refreshEntitlement', () => {
  it('takes an older server without payments as free', async () => {
    await access.refreshEntitlement(session(() => { throw new SyncHttpError(404, 'Not found'); }));
    expect(useAccessStore.getState().entitlement?.access).toBe('free');
    await expect(access.refreshEntitlement(session(() => { throw new SyncHttpError(500, 'down'); }))).rejects.toThrow('down');
  });

  it('reads a server from before family unlocks: its own unlocks and gifts as paid, no limit', async () => {
    const old = { access: 'slot', trialEndsAt: 1, graceEndsAt: null, slots: 1, freeSlots: 0, devices: [{ id: 'a', access: 'unlock' }, { id: 'b', access: 'slot' }, { id: 'c', access: 'readOnly' }], photoBytes: 0, photoLimit: 1 };
    await access.refreshEntitlement(session((_, path) => (path === '/v1/entitlement' ? old : {})));
    expect(useAccessStore.getState().entitlement).toMatchObject({
      access: 'paid',
      tier: 'family',
      deviceLimit: null,
      trialStartsOnJoin: false,
      inactiveDays: null,
      devices: [{ id: 'a', access: 'paid' }, { id: 'b', access: 'paid' }, { id: 'c', access: 'readOnly' }],
    });
  });

  it('asks no store on a free (self-hosted) server', async () => {
    await access.refreshEntitlement(hosted('free', 'https://sync.example.org'));
    expect(store.storePrices).not.toHaveBeenCalled();
  });

  it("never shows another server the device's store purchases", async () => {
    store.unsentPurchases.mockResolvedValue([{ purchase: { purchaseToken: 'secret-token' }, kind: 'family' }]);
    const other = hosted('trial', 'https://sync.example.org');
    await access.refreshEntitlement(other);
    await flush();
    expect(store.unsentPurchases).not.toHaveBeenCalled();
    expect(purchases(other)).toEqual([]);
    expect(useAccessStore.getState().prices).toEqual({}); // nothing to buy there
    useAccessStore.setState({ prices: PRICES });
    await expect(access.buy(other, 'family')).rejects.toThrow();
    expect(store.purchase).not.toHaveBeenCalled();
  });

  it('on the official server: reads the prices once and sends purchases that never arrived (in the foreground)', async () => {
    store.unsentPurchases.mockResolvedValue([{ purchase: { purchaseToken: 'paid-offline' }, kind: 'backup' }]);
    const api = hosted('readOnly');
    appState.currentState = 'background';
    await access.refreshEntitlement(api);
    await vi.waitFor(() => expect(useAccessStore.getState().prices).toEqual(PRICES));
    expect(purchases(api)).toEqual([]);

    appState.currentState = 'active';
    await access.refreshEntitlement(api);
    await vi.waitFor(() => expect(purchases(api)).toEqual([{ store: 'google', product: PRODUCTS.backup, token: 'paid-offline' }]));
    expect(store.storePrices).toHaveBeenCalledTimes(1);
    expect(store.finish).toHaveBeenCalled();
    store.unsentPurchases.mockResolvedValue([]);
  });

  it('buys through the test store when the server offers it', async () => {
    server.testPurchases = true;
    const api = hosted('trial', 'https://test.example.org');
    await access.refreshEntitlement(api);
    expect(useAccessStore.getState().testPurchases).toBe(true);
    expect(access.canBuy()).toBe(true);
    await access.buy(api, 'family');
    expect(purchases(api)).toEqual([{ store: 'test', product: PRODUCTS.family, token: 'test-r4nd0m' }]);
    expect(store.purchase).not.toHaveBeenCalled();
    await access.restore(api, { move: true });
    expect(purchases(api).at(-1)).toEqual({ store: 'test', product: PRODUCTS.family, token: 'test-r4nd0m', move: true });
    await access.refundLastTest(api);
    expect(api.request).toHaveBeenLastCalledWith('POST', '/v1/purchases/test/refund', { token: 'test-r4nd0m' });
    expect(useAccessStore.getState().testTokens).toEqual([]);
    await expect(access.refundLastTest(api)).rejects.toThrow();
  });
});

describe('buy', () => {
  beforeEach(() => useAccessStore.setState({ prices: PRICES }));

  it('buys in the store, hands the purchase to the server, then finishes it', async () => {
    const api = hosted('readOnly');
    expect(await access.buy(api, 'family')).toMatchObject({ access: 'paid', tier: 'family' });
    expect(store.purchase).toHaveBeenCalledWith('family', 'dev-1', expect.any(Function));
    expect(purchases(api)).toEqual([{ store: 'google', product: PRODUCTS.family, token: 'bought-family' }]);
    expect(store.finish).toHaveBeenCalledWith({ productId: 'family', purchaseToken: 'bought-family' });
    expect(useAccessStore.getState().entitlement?.access).toBe('paid');
  });

  it('sends a purchase that came through after the app stopped waiting', async () => {
    const api = hosted('readOnly');
    store.purchase.mockRejectedValueOnce(new PurchaseCancelled());
    await expect(access.buy(api, 'family')).rejects.toBeInstanceOf(PurchaseCancelled);
    expect(purchases(api)).toEqual([]);
    const onLate = store.purchase.mock.calls.at(-1)?.[2];
    onLate?.({ productId: 'family', purchaseToken: 'late' });
    await vi.waitFor(() => expect(purchases(api)).toEqual([{ store: 'google', product: PRODUCTS.family, token: 'late' }]));
    await vi.waitFor(() => expect(store.finish).toHaveBeenCalledWith({ productId: 'family', purchaseToken: 'late' }));
  });

  it('restores what the account already owns instead of buying it again', async () => {
    store.purchase.mockRejectedValueOnce(new AlreadyOwned());
    const api = hosted('readOnly');
    await access.buy(api, 'family');
    expect(purchases(api)).toEqual([{ store: 'google', product: PRODUCTS.family, token: 'owned' }]);
  });

  it('restores the best purchase first, and stops once the family has Family', async () => {
    store.ownedPurchases.mockResolvedValueOnce([
      { kind: 'backup', purchase: { purchaseToken: 'b' } },
      { kind: 'family', purchase: { purchaseToken: 'f' } },
    ]);
    const api = hosted('readOnly');
    await access.restore(api);
    expect(purchases(api)).toEqual([{ store: 'google', product: PRODUCTS.family, token: 'f' }]);
  });

  it("says so when the purchase unlocks another family, and doesn't move it", async () => {
    const api = session((m, p) => {
      if (m === 'POST' && p === '/v1/purchases') throw new SyncHttpError(409, 'In use', { purchaseInUse: true, movableAt: 123 });
    });
    const error = await access.restore(api).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(access.PurchaseInUse);
    expect(error).toMatchObject({ kind: 'family', movableAt: 123 });
    // The server has it, so the store can let it go.
    expect(store.finish).toHaveBeenCalled();
  });

  it('moves the purchase in hand, without asking the store for its list again', async () => {
    const refused = session((m, p) => {
      if (m === 'POST' && p === '/v1/purchases') throw new SyncHttpError(409, 'In use', { purchaseInUse: true });
    });
    const taken = await access.buy(refused, 'family').catch((e: unknown) => e);
    expect(taken).toBeInstanceOf(access.PurchaseInUse);
    store.ownedPurchases.mockClear();
    const api = hosted('trial');
    await access.moveHere(api, taken as InstanceType<typeof access.PurchaseInUse>);
    expect(purchases(api)).toEqual([{ store: 'google', product: PRODUCTS.family, token: 'bought-family', move: true }]);
    expect(store.ownedPurchases).not.toHaveBeenCalled();
    // Offline, a move isn't sent again by itself, so it doesn't promise that.
    const offline = session(() => { throw new SyncHttpError(0, 'offline'); });
    await expect(access.moveHere(offline, taken as InstanceType<typeof access.PurchaseInUse>)).rejects.toThrow('offline');
  });

  it('counts a purchase the server took, even when the store fails to finish it', async () => {
    store.finish.mockRejectedValueOnce(new Error('StoreKit'));
    const api = hosted('readOnly');
    expect(await access.buy(api, 'family')).toMatchObject({ access: 'paid' });
    expect(useAccessStore.getState().entitlement?.access).toBe('paid');
  });

  it.each([
    [new SyncHttpError(409, "The payment isn't through yet", { purchasePending: true }), PurchasePending],
    [new SyncHttpError(403, 'This purchase was refunded'), Error],
    [new SyncHttpError(0, 'offline'), Error],
    [new SyncHttpError(503, 'busy'), Error],
  ])('explains a refused purchase (%s)', async (refusal, kind) => {
    const api = session(() => { throw refusal; });
    const error = await access.buy(api, 'family').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(kind);
    expect((error as Error).message).not.toBe(refusal.message); // the app's own words
    expect(store.finish).not.toHaveBeenCalled(); // not taken: sent again later
  });

  it('sends a purchase once even when a second run finds it unfinished meanwhile', async () => {
    let answer: (e: EntitlementResponse) => void = () => {};
    const api = session((m, p) => (m === 'POST' && p === '/v1/purchases' ? new Promise((r) => (answer = r)) : entitlement('readOnly')));
    store.unsentPurchases.mockResolvedValue([{ purchase: { purchaseToken: 'bought-family' }, kind: 'family' }]);
    const buying = access.buy(api, 'family');
    await vi.waitFor(() => expect(purchases(api)).toHaveLength(1));
    // Closing the store's sheet starts a run, which finds the same purchase unfinished.
    await access.refreshEntitlement(api);
    await flush();
    answer(entitlement('paid'));
    await buying;
    expect(purchases(api)).toHaveLength(1);
    store.unsentPurchases.mockResolvedValue([]);
  });
});

describe('restoreQuietly', () => {
  it('brings the account’s purchase to this family after joining, unless another family has it', async () => {
    useAccessStore.setState({ entitlement: entitlement('trial'), prices: PRICES });
    expect(await access.restoreQuietly(hosted('trial'))).toBe('restored');
    expect(store.ownedPurchases).toHaveBeenCalledWith({ quiet: true });

    useAccessStore.setState({ entitlement: entitlement('trial') }); // the restore above unlocked this family
    const inUse = session(() => { throw new SyncHttpError(409, 'In use', { purchaseInUse: true }); });
    expect(await access.restoreQuietly(inUse)).toBeInstanceOf(access.PurchaseInUse);
    const offline = session(() => { throw new SyncHttpError(0, 'offline'); });
    expect(await access.restoreQuietly(offline)).toBeNull();
  });

  it('leaves it alone in the background, with Family already, on a free server or without one owned', async () => {
    useAccessStore.setState({ prices: PRICES });
    for (const a of ['free', 'paid'] as const) {
      useAccessStore.setState({ entitlement: entitlement(a) });
      expect(await access.restoreQuietly(hosted(a))).toBeNull();
    }
    useAccessStore.setState({ entitlement: entitlement('trial') });
    appState.currentState = 'background';
    expect(await access.restoreQuietly(hosted('trial'))).toBeNull();
    appState.currentState = 'active';
    store.ownedPurchases.mockResolvedValueOnce([]);
    expect(await access.restoreQuietly(hosted('trial'))).toBeNull();
    expect(store.purchase).not.toHaveBeenCalled();
  });
});

describe('forgetAccess', () => {
  it('forgets the access and test purchases when sync is turned off', () => {
    useAccessStore.setState({ entitlement: entitlement('paid'), testPurchases: true, testTokens: [{ kind: 'family', token: 't' }] });
    access.forgetAccess();
    expect(useAccessStore.getState()).toMatchObject({ entitlement: null, testPurchases: false, testTokens: [] });
  });
});

describe('the hooks the screens use', () => {
  afterEach(cleanup);

  it('show the pretend access in dev tools, else the server’s', () => {
    const { result } = renderHook(() => access.useAccess());
    expect(result.current).toBeNull();
    act(() => useAccessStore.setState({ entitlement: entitlement('trial') }));
    expect(result.current).toBe('trial');
    act(() => useAccessStore.setState({ pretend: 'readOnly' }));
    expect(result.current).toBe('readOnly');
  });

  it('show dev tools only in dev builds or on a test-store server', () => {
    const { result } = renderHook(() => access.useDevTools());
    expect(result.current).toBe(false);
    act(() => useAccessStore.setState({ testPurchases: true }));
    expect(result.current).toBe(true);
  });

  it("show the store's price once it answers, never a guess, and whether buying works", async () => {
    // A fresh app run: the store hasn't been asked for its prices yet (the tests above asked it).
    vi.resetModules();
    const fresh = await import('./access');
    const state = fresh.useAccessStore;
    const price = renderHook(() => fresh.useStorePrice('family'));
    const can = renderHook(() => fresh.useCanBuy('family'));
    const unavailable = renderHook(() => fresh.useStoreUnavailable());
    expect([price.result.current, can.result.current, unavailable.result.current]).toEqual([null, false, false]);
    await waitFor(() => expect(price.result.current).toBe('€14,99'));
    expect(can.result.current).toBe(true);
    expect(store.storePrices).toHaveBeenCalledTimes(1);

    // A build from outside a store: the store answers, without our products.
    act(() => state.setState({ prices: {} }));
    expect([price.result.current, can.result.current, unavailable.result.current]).toEqual([null, false, true]);
    // The test store prices everything, and sells.
    act(() => state.setState({ testPurchases: true }));
    expect([price.result.current, can.result.current, unavailable.result.current]).toEqual(['€14.99', true, false]);
  });
});
