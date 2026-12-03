import { t } from '@subby/shared/i18n';
import { MINUTE_MS } from '@subby/shared';
import { useEffect } from 'react';
import { create } from 'zustand';
import * as Crypto from 'expo-crypto';
import { AppState } from 'react-native';
import { PRODUCTS, type EntitlementResponse, type ProductKind, type PurchaseInUseResponse, type SyncAccess } from '@subby/shared/sync';
import type { Purchase } from 'expo-iap';
import { isHttpError, checkServer, isOfficialServer, type SyncSession } from './api';
import { AlreadyOwned, PurchasePending, finish, ownedPurchases, purchase, storeName, storePrices, unsentPurchases } from './store';

/**
 * Whether this device may write to the family on the server (PROJECT.md §3), for the unlock screens and the engine.
 * Self-hosted servers answer `free`. Reading never needs an unlock, only sharing what this device logs.
 */
type AccessState = {
  entitlement: EntitlementResponse | null;
  /**
   * The server takes the pretend store (TEST_PURCHASES=1, never on the official server); the app then buys through
   * it, release builds too, so the whole flow can be tried on devices without paying.
   */
  testPurchases: boolean;
  /** Dev tools (dev builds, or a test-store server): pretend to be in this state, to look at the screens. */
  pretend: SyncAccess | null;
  /** Test-store tokens bought in this session, so one can be refunded again. */
  testTokens: { kind: ProductKind; token: string }[];
  /** The real store's prices, in the account's currency, once asked (`null`: not yet). Empty where buying doesn't work. */
  prices: Partial<Record<ProductKind, string>> | null;
};

export const useAccessStore = create<AccessState>(() => ({ entitlement: null, testPurchases: false, pretend: null, testTokens: [], prices: null }));

/** The access the screens show: the dev pretend state, else the server's answer (null until known). */
export function useAccess(): SyncAccess | null {
  return useAccessStore((s) => s.pretend || s.entitlement?.access || null);
}

/** Whether to show the dev tools: dev builds, or a server with the test store. */
export const useDevTools = () => useAccessStore((s) => __DEV__ || s.testPurchases);

/** Whether this device's writes reach the family. Unknown counts as yes, so a server hiccup doesn't stop pushing. */
export const canWrite = () => useAccessStore.getState().entitlement?.access !== 'readOnly';

/** Each sync run: reads this device's access. An older server without payments is `free`. */
export async function refreshEntitlement(api: SyncSession) {
  try {
    const entitlement = fromOlderServer(await api.request<EntitlementResponse | OlderEntitlement>('GET', '/v1/entitlement'));
    const testPurchases = entitlement.access !== 'free' ? Boolean((await checkServer(api.server)).testPurchases) : false;
    useAccessStore.setState({ entitlement, testPurchases });
    if (entitlement.access === 'free' || testPurchases) return;
    // Real store purchases belong to the official server only: a purchase token can move the unlock to whoever
    // presents it, so another server (misconfigured or hostile) must never see one.
    if (isOfficialServer(api.server)) startStoreCheck(api);
    else {
      useAccessStore.setState({ prices: {} }); // nothing to buy there (`useStoreUnavailable`)
      storeAsked = false; // asked again on the official server
    }
  } catch (e) {
    if (isHttpError(e, 404)) {
      useAccessStore.setState({ entitlement: FREE, testPurchases: false });
      return;
    }
    throw e;
  }
}

/**
 * A server from before family unlocks (LAUNCH.md P4) answers per phone: its own `unlock` or a gifted `slot`, and no
 * tier or limit. Read as paid, with the family's tier from them and no limit (that server enforces none), so the
 * screens never meet an access they don't know. Until the official server runs P4; then this can go.
 */
type OlderEntitlement = Omit<EntitlementResponse, 'access' | 'devices' | 'tier' | 'deviceLimit' | 'trialStartsOnJoin' | 'inactiveDays'> & {
  access: string;
  devices: { id: string; access: string }[];
  trialStartsOnJoin?: boolean;
  inactiveDays?: number | null;
};
function fromOlderServer(e: EntitlementResponse | OlderEntitlement): EntitlementResponse {
  if ('tier' in e) return e;
  const paid = (a: string): SyncAccess => (a === 'unlock' || a === 'slot' ? 'paid' : (a as SyncAccess));
  const devices = e.devices.map((d) => ({ id: d.id, access: paid(d.access) }));
  return {
    ...e,
    access: paid(e.access),
    tier: devices.some((d) => d.access === 'paid') ? 'family' : 'none',
    deviceLimit: null,
    trialStartsOnJoin: e.trialStartsOnJoin ?? false,
    devices,
    inactiveDays: e.inactiveDays ?? null,
  };
}

const FREE: EntitlementResponse = {
  access: 'free',
  tier: 'none',
  deviceLimit: null,
  trialEndsAt: null,
  trialStartsOnJoin: false,
  graceEndsAt: null,
  devices: [],
  photoBytes: 0,
  photoLimit: null,
  inactiveDays: null,
};

export function forgetAccess() {
  useAccessStore.setState({ entitlement: null, testPurchases: false, pretend: null, testTokens: [] });
}

/**
 * Hosted, with the real store: its prices (once per app run), and purchases paid for but never sent (each run, in
 * the foreground only: background runs don't open the billing connection). Never fails the run.
 */
let storeAsked = false;
async function checkStore(api: SyncSession) {
  try {
    if (!storeAsked) {
      useAccessStore.setState({ prices: await storePrices() });
      storeAsked = true;
    }
    if (AppState.currentState !== 'active') return;
    for (const { purchase: p, kind } of await unsentPurchases(api.deviceId)) await send(api, p, kind);
  } catch (e) {
    storeFailedAt = Date.now();
    console.warn('Store check failed', e); // i18n-ignore
  }
}

/** After a failed store check, how long until the next one. */
const STORE_RETRY_MS = 10 * MINUTE_MS;
let storeCheck: Promise<void> | null = null;
let storeFailedAt: number | null = null;

/**
 * `checkStore` without waiting for it, one at a time. Play Billing that's missing or not answering takes ~30 s
 * per call (seen on an emulator); awaited, it held up every sync run, and joining waited for three of them.
 * After a failure it's left alone for `STORE_RETRY_MS`.
 */
function startStoreCheck(api: SyncSession) {
  if (storeCheck || (storeFailedAt !== null && Math.abs(Date.now() - storeFailedAt) < STORE_RETRY_MS)) return;
  storeCheck = checkStore(api).finally(() => {
    storeCheck = null;
  });
}

/**
 * Before sync is set up (or when moving to Subby Sync): the store's prices, so the price shown is in the account's
 * currency from the start. Once per app run, like `checkStore`; nothing on failure (no price is shown then).
 */
export async function ensurePrices() {
  if (storeAsked || useAccessStore.getState().prices) return;
  storeAsked = true;
  try {
    useAccessStore.setState({ prices: await storePrices() });
  } catch (e) {
    storeAsked = false;
    console.warn('Store prices failed', e); // i18n-ignore
  }
}

/** `usePrice`, asking the store first where sync isn't set up yet (the setup and move screens). */
export function useStorePrice(kind: ProductKind) {
  useEffect(() => {
    void ensurePrices();
  }, []);
  return usePrice(kind);
}

/** The test store's prices (nothing is charged there). */
const TEST_PRICES: Partial<Record<ProductKind, string>> = { family: '€14.99' }; // i18n-ignore

/**
 * The price to show for `kind`: the store's, in the account's currency. Null until the store answers (or where it
 * can't sell): the screens then say it without a price, never a guess in another currency.
 */
export const usePrice = (kind: ProductKind): string | null => useAccessStore((s) => (s.testPurchases ? (TEST_PRICES[kind] ?? null) : (s.prices?.[kind] ?? null)));

/** Whether buying works here: the test store on a server that takes it, or a store that knows the product. */
export const canBuy = (kind: ProductKind = 'family') => {
  const { testPurchases, prices } = useAccessStore.getState();
  return testPurchases || Boolean(prices?.[kind]);
};

/**
 * `canBuy` for rendering: re-renders when the store's prices arrive. Reading `canBuy()` while rendering didn't:
 * the store's price was often the same text as the placeholder shown before it, so nothing else on the screen
 * changed and the buttons stayed disabled.
 */
export const useCanBuy = (kind: ProductKind = 'family') => useAccessStore((s) => s.testPurchases || Boolean(s.prices?.[kind]));

/** `canBuy`, and never the real store on another server than the official one (see `refreshEntitlement`). */
const canBuyOn = (api: SyncSession, kind: ProductKind = 'family') =>
  canBuy(kind) && (useAccessStore.getState().testPurchases || isOfficialServer(api.server));

/** Whether the store was asked and can't sell here (a build that didn't come from a store, no Play Store). */
export const useStoreUnavailable = () => useAccessStore((s) => !s.testPurchases && s.prices !== null && !s.prices.family);

/**
 * Hands a paid purchase to the server, which checks it with the store, then finishes it (StoreKit). A server that
 * can't be reached leaves it unsent: it's sent again on the next sync run.
 */
function send(api: SyncSession, p: Purchase, kind: ProductKind, move = false): Promise<EntitlementResponse> {
  // Closing the store's sheet brings the app back to the foreground, which starts a sync run that finds the same
  // purchase still unfinished: one request per purchase, or Google answers the second's acknowledge with 409.
  const key = `${p.purchaseToken!}:${move}`;
  let pending = sending.get(key);
  if (!pending) {
    pending = sendOnce(api, p, kind, move).finally(() => sending.delete(key));
    sending.set(key, pending);
  }
  return pending;
}
const sending = new Map<string, Promise<EntitlementResponse>>();

async function sendOnce(api: SyncSession, p: Purchase, kind: ProductKind, move: boolean) {
  let entitlement: EntitlementResponse;
  try {
    entitlement = await api.request<EntitlementResponse>('POST', '/v1/purchases', { store: storeName(), product: PRODUCTS[kind], token: p.purchaseToken!, ...(move ? { move } : {}) });
  } catch (e) {
    const taken = inUse(e, kind, p);
    if (taken) {
      // The server has the purchase, so StoreKit may let it go, or it's sent again every run.
      await finish(p).catch(() => {});
      throw taken;
    }
    if (isHttpError(e, 409) && /isn.t through/.test(e.message)) throw new PurchasePending(); // i18n-ignore
    // Refunded or cancelled (the server consumes a refunded Google purchase, so the account can buy again).
    if (isHttpError(e, 403) && /cancelled|refunded/.test(e.message)) throw new Error(t('access.refunded')); // i18n-ignore
    // Never for a move: the next sync doesn't send it again, so the error itself says what went wrong.
    if (!move && (!isHttpError(e) || e.status === 0 || e.status >= 500)) throw new Error(t('access.sendLater'));
    throw e;
  }
  useAccessStore.setState({ entitlement });
  // The server has it: one StoreKit couldn't finish is still unfinished, so the next run sends and finishes it.
  await finish(p).catch(() => {});
  return entitlement;
}

/**
 * This store account's purchase unlocks another family (an earlier one, or a partner's on a shared account).
 * Nothing moved; `moveHere` takes it, unless it moved within a month (`movableAt`).
 */
export class PurchaseInUse extends Error {
  constructor(
    readonly kind: ProductKind,
    readonly movableAt: number | null,
    /** The store's purchase, to move without asking the store again (not for the test store). */
    readonly purchase?: Purchase,
  ) {
    super('This purchase unlocks another family'); // i18n-ignore
  }
}

/** `PurchaseInUse` for the server's answer that says so, else null. */
function inUse(e: unknown, kind: ProductKind = 'family', purchase?: Purchase): PurchaseInUse | null {
  if (!isHttpError(e, 409) || !e.body?.purchaseInUse) return null;
  const body = e.body as Partial<PurchaseInUseResponse>;
  return new PurchaseInUse(kind, typeof body.movableAt === 'number' ? body.movableAt : null, purchase);
}

/**
 * Moves the purchase to this family, once the person said so. It sends the one already in hand: listing the store's
 * purchases again asks for the Apple password a second time, and can come back empty (the sandbox, 2026-12-03).
 */
export function moveHere(api: SyncSession, taken: PurchaseInUse): Promise<EntitlementResponse> {
  if (!taken.purchase) return restore(api, { move: true });
  if (!canBuyOn(api)) return Promise.reject(new Error(t('access.storeUnavailable')));
  return send(api, taken.purchase, taken.kind, true);
}

/**
 * Buys `kind` for this device's family and tells the server, which checks it with the store and answers with the
 * new access. The app only offers Subby Family; the test store takes any kind (the server's tests use them).
 */
export async function buy(api: SyncSession, kind: ProductKind) {
  if (!canBuyOn(api, kind)) throw new Error(t('access.storeUnavailable'));
  if (!useAccessStore.getState().testPurchases) {
    try {
      // A purchase that only comes through after the app stopped waiting (see `purchase`) is sent then.
      const late = (p: Purchase) => void send(api, p, kind).catch(() => {});
      return await send(api, await purchase(kind, api.deviceId, late), kind);
    } catch (e) {
      // The account bought it before (for this family or another): bring it here instead.
      if (e instanceof AlreadyOwned) return restore(api);
      throw e;
    }
  }
  const token = `test-${Crypto.randomUUID()}`;
  const entitlement = await api.request<EntitlementResponse>('POST', '/v1/purchases', { store: 'test', product: PRODUCTS[kind], token });
  useAccessStore.setState((s) => ({ entitlement, testTokens: [...s.testTokens, { kind, token }] }));
  return entitlement;
}

/**
 * Sends this store account's purchases again, so they unlock this device's family (after a reinstall, a new family,
 * or one that was deleted). One tied to another family: `PurchaseInUse` unless `move` (asked first). The best
 * purchase goes first: Family needs nothing else.
 */
export async function restore(api: SyncSession, { move = false } = {}) {
  if (!canBuyOn(api)) throw new Error(t('access.storeUnavailable'));
  const owned = useAccessStore.getState().testPurchases
    ? useAccessStore.getState().testTokens.map(({ kind, token }) => ({ kind, purchase: { purchaseToken: token } as Purchase, test: true }))
    : (await ownedPurchases()).map((o) => ({ ...o, test: false }));
  if (!owned.length) throw new Error(t('sync.error.noUnlock'));
  const order: ProductKind[] = ['family', 'upgrade', 'backup'];
  owned.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  let entitlement: EntitlementResponse | null = null;
  let taken: PurchaseInUse | null = null;
  for (const o of owned) {
    try {
      entitlement = o.test ? await sendTest(api, o.kind, o.purchase.purchaseToken!, move) : await send(api, o.purchase, o.kind, move);
    } catch (e) {
      const other = e instanceof PurchaseInUse ? e : inUse(e, o.kind);
      if (!other) throw e;
      taken ??= other;
    }
    if (entitlement?.tier === 'family') return entitlement;
  }
  // Something still unlocks another family: ask (the caller offers to move it).
  if (taken) throw taken;
  return entitlement!;
}

async function sendTest(api: SyncSession, kind: ProductKind, token: string, move: boolean) {
  try {
    const entitlement = await api.request<EntitlementResponse>('POST', '/v1/purchases', { store: 'test', product: PRODUCTS[kind], token, ...(move ? { move } : {}) });
    useAccessStore.setState({ entitlement });
    return entitlement;
  } catch (e) {
    throw inUse(e, kind) ?? e;
  }
}

/**
 * After joining, and when the Sync screen opens on a device of a family without Family: if this store account has
 * a purchase no other family uses, it unlocks this one without asking. Tied to another family: the
 * `PurchaseInUse`, and the Sync screen asks once. Offline, refunded or no store: nothing.
 */
export async function restoreQuietly(api: SyncSession): Promise<'restored' | PurchaseInUse | null> {
  try {
    const { testPurchases, entitlement } = useAccessStore.getState();
    // Background runs don't open the billing connection.
    if (AppState.currentState !== 'active' || testPurchases || !canBuyOn(api) || !entitlement || entitlement.access === 'free' || entitlement.tier === 'family') return null;
    const owned = await ownedPurchases({ quiet: true });
    if (!owned.length) return null;
    const before = entitlement.tier;
    let taken: PurchaseInUse | null = null;
    for (const { purchase: p, kind } of owned) {
      try {
        await send(api, p, kind);
      } catch (e) {
        if (!(e instanceof PurchaseInUse)) throw e;
        taken ??= e;
      }
    }
    if (useAccessStore.getState().entitlement?.tier !== before) return 'restored';
    return taken;
  } catch (e) {
    // Refunded, offline, no store: nothing.
    return e instanceof PurchaseInUse ? e : null;
  }
}

/** On a test-store server: refunds the last test purchase, to see what a refund does. */
export async function refundLastTest(api: SyncSession) {
  const last = useAccessStore.getState().testTokens.at(-1);
  if (!last) throw new Error(t('sync.error.noTestPurchase'));
  const entitlement = await api.request<EntitlementResponse>('POST', '/v1/purchases/test/refund', { token: last.token });
  useAccessStore.setState((s) => ({ entitlement, testTokens: s.testTokens.slice(0, -1) }));
  return entitlement;
}
