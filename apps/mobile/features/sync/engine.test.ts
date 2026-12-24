import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { identityFromSeed } from '@subby/shared/crypto';
import type { SyncSettings } from '../../store/useSettingsStore';

// The real engine, state and API client against a local server; the database, stores, notifications and native
// modules are stubbed (nothing here gets as far as using them).
const events: string[] = [];
const settingsStore = create<{ sync: SyncSettings | null; set: (key: 'sync', value: SyncSettings | null) => Promise<void> }>((set) => ({
  sync: null,
  set: async (_key, value) => {
    if (value === null) events.push('settings cleared');
    set({ sync: value });
  },
}));
vi.mock('../../store/useSettingsStore', () => ({ useSettingsStore: settingsStore }));
vi.mock('expo/fetch', () => ({ fetch: globalThis.fetch }));
vi.mock('expo-device', () => ({}));
vi.mock('expo-application', () => ({}));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('../../db/client', () => ({ db: {}, schema: {} }));
vi.mock('./pending', () => ({}));
vi.mock('../../store/useChildStore', () => ({}));
vi.mock('../../store/useLogStore', () => ({}));
vi.mock('../../store/useActiveChild', () => ({}));
vi.mock('../reminders/family', () => ({ notifyFamily: vi.fn(), notifyRemoved: vi.fn() }));
vi.mock('../reminders/scheduler', () => ({}));
vi.mock('./records', () => ({}));
vi.mock('./photos', () => ({}));
vi.mock('./family', () => ({}));
vi.mock('./live', () => ({ closeLive: vi.fn() }));
vi.mock('./access', () => ({ canWrite: () => false, forgetAccess: vi.fn(), useAccessStore: { getState: () => ({}) } }));
const backgroundTime = vi.hoisted(() => ({ begin: vi.fn(), end: vi.fn() }));
vi.mock('../../modules/subby-background-time', () => ({ backgroundTime }));
const inactivity = vi.hoisted(() => ({ cancelInactivityWarning: vi.fn(async () => {}), planInactivityWarning: vi.fn(async () => {}) }));
vi.mock('./inactivity', () => inactivity);
vi.mock('./apply', () => ({ takePulledLogs: () => [], quietNextRun: () => {} }));
const identity = identityFromSeed(new Uint8Array(32));
vi.mock('./keystore', () => ({
  IdentityLostError: class extends Error {},
  hasDeviceIdentity: () => true,
  deviceIdentity: () => identity,
  clearSyncSecrets: async () => {},
}));

const { syncNow, requestSync, syncBeforeSuspend, turnOffSync } = await import('./engine');
const { SyncCancelled } = await import('./api');
const { cancelSession, dropSession, saveSync, sessionFor, useSyncStore } = await import('./state');

let server: Server;
let url = '';
/** Requests to the family's log: the first one is never answered (a stalled connection), later ones fail. */
let logRequests = 0;
/** How later log requests fail: 500 is retried with backoff, 400 isn't. */
let logStatus = 500;
let stalled: ServerResponse | null = null;
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/v1/auth/challenge') return void res.end(JSON.stringify({ challenge: 'c' }));
    if (req.url === '/v1/auth/verify') return void res.end(JSON.stringify({ token: 't', familyId: 'f', deviceId: 'd' }));
    if (req.url === '/v1/families/me/log' && logRequests++ === 0) {
      stalled = res;
      res.on('close', () => events.push('stalled request closed'));
      return;
    }
    res.statusCode = req.url === '/v1/families/me/log' ? logStatus : 500;
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  stalled?.destroy();
  server.close();
});

const family = (familyId: string): SyncSettings => ({
  server: url,
  familyId,
  deviceId: '01a1aff5-1af5-7274-9206-34904232e045',
  lastSeq: 0,
  lastSyncedAt: null,
  knownDevices: [],
});

beforeEach(() => {
  events.length = 0;
  logRequests = 0;
  logStatus = 500;
  dropSession();
  inactivity.planInactivityWarning.mockClear();
});

describe('turning sync off', () => {
  it('cancels the run going on and waits for it before forgetting anything', async () => {
    await settingsStore.getState().set('sync', family('01a1aff5-0000-7000-8000-000000000001'));
    const run = syncNow().then(() => events.push('run ended'));
    await vi.waitFor(() => expect(stalled).not.toBeNull());

    const started = Date.now();
    await turnOffSync();
    await run;
    // The stalled request was given up at once (not after its time limit), the run ended, then the settings went.
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.indexOf('run ended')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('run ended')).toBeLessThan(events.indexOf('settings cleared'));
    await vi.waitFor(() => expect(events).toContain('stalled request closed'));
    expect(settingsStore.getState().sync).toBeNull();
    expect(useSyncStore.getState().phase).toBe('off');
    expect(useSyncStore.getState().error).toBeNull();
    expect(inactivity.planInactivityWarning).not.toHaveBeenCalled();
    expect(inactivity.cancelInactivityWarning).toHaveBeenCalled();
  });

  it('starts no run meanwhile', async () => {
    await settingsStore.getState().set('sync', family('01a1aff5-0000-7000-8000-000000000002'));
    logRequests = 1; // nothing stalls this time
    const off = turnOffSync();
    await syncNow(); // resolves at once, nothing asked of the server
    requestSync(0);
    await off;
    await new Promise((r) => setTimeout(r, 50));
    // Only leaving the family talked to the server (its log request).
    expect(logRequests).toBe(2);
  });
});

describe('the sync settings', () => {
  it('take a write meant for another family nowhere', async () => {
    await settingsStore.getState().set('sync', family('01a1aff5-0000-7000-8000-000000000003'));
    await saveSync({ lastSeq: 7 }, '01a1aff5-0000-7000-8000-000000000003');
    await saveSync({ lastSeq: 4000, pulledEpochs: 3 }, '01a1aff5-0000-7000-8000-00000000dead');
    await saveSync({ lastSyncedAt: 1 });
    expect(settingsStore.getState().sync).toMatchObject({ lastSeq: 7, lastSyncedAt: 1 });
    expect(settingsStore.getState().sync?.pulledEpochs).toBeUndefined();
  });

  it('hand out only cancelled sessions while sync is being turned off', async () => {
    const settings = family('01a1aff5-0000-7000-8000-000000000004');
    const before = sessionFor(settings);
    cancelSession();
    await expect(before.request('GET', '/v1/keys')).rejects.toBeInstanceOf(SyncCancelled);
    // A session asked for afterwards (another server, or none yet) is cancelled too, until it's dropped.
    await expect(sessionFor({ ...settings, server: `${url}/other` }).request('GET', '/v1/keys')).rejects.toBeInstanceOf(SyncCancelled);
    dropSession();
    await expect(sessionFor(settings).request('GET', '/v1/keys')).rejects.toMatchObject({ status: 500 });
  });
});

describe('leaving the foreground', () => {
  it('sends a waiting run at once, holding background time until it is done, and tries a failed one once more', async () => {
    await settingsStore.getState().set('sync', family('01a1aff5-0000-7000-8000-000000000003'));
    logRequests = 1; // the log answers 500: every run fails
    backgroundTime.begin.mockClear();
    backgroundTime.end.mockClear();
    requestSync(60_000);
    const leaving = syncBeforeSuspend();
    expect(backgroundTime.begin).toHaveBeenCalledWith(30);
    await leaving;
    // Two runs, each stopping at the log; the hold ended once, after both.
    expect(logRequests).toBe(3);
    expect(backgroundTime.begin).toHaveBeenCalledTimes(1);
    expect(backgroundTime.end).toHaveBeenCalledTimes(1);
    await turnOffSync(); // drops the retry the failures asked for
  });

  it('holds nothing when there is nothing to send', async () => {
    await settingsStore.getState().set('sync', family('01a1aff5-0000-7000-8000-000000000004'));
    logRequests = 1;
    backgroundTime.begin.mockClear();
    await syncBeforeSuspend();
    expect(backgroundTime.begin).not.toHaveBeenCalled();
    expect(logRequests).toBe(1);
    await turnOffSync();
  });
});

describe('runs', () => {
  it('still run for a request made during a run that failed without a retry', async () => {
    await settingsStore.getState().set('sync', family('01a1aff5-0000-7000-8000-000000000005'));
    logRequests = 1;
    logStatus = 400; // not retried: needs something to change first (here the stubbed database's error ends the run)
    const run = syncNow();
    void syncNow().catch(() => {}); // a new entry, logged while the run goes on
    await expect(run).rejects.toThrow();
    await vi.waitFor(() => expect(logRequests).toBe(3)); // the failed run, then the one asked for
    await new Promise((r) => setTimeout(r, 100));
    expect(logRequests).toBe(3); // and no more: nothing was asked during that one
    await turnOffSync();
  });

  it('keep the earliest waiting run: a later request never pushes it back', async () => {
    await settingsStore.getState().set('sync', family('01a1aff5-0000-7000-8000-000000000006'));
    logRequests = 1;
    logStatus = 400;
    requestSync(50); // a live notice
    requestSync(5 * 60_000); // a retry after a failure, asked a moment later
    await vi.waitFor(() => expect(logRequests).toBe(2), { timeout: 1000 });
    await turnOffSync();
  });
});
