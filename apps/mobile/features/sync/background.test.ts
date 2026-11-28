import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncSettings } from '../../store/useSettingsStore';
import { fakeNativeModule } from '../../test/fakeNative';

// The OS's background tasks and push, `require`d by background.ts when it loads.
const tasks = new Map<string, () => Promise<unknown>>();
const registered = new Set<string>();
const os = {
  status: 1,
  token: 'fcm-token-1' as string | Error,
  taskManager: {
    defineTask: (name: string, run: () => Promise<unknown>) => void tasks.set(name, run),
    isTaskRegisteredAsync: async (name: string) => registered.has(name),
  },
  backgroundTask: {
    BackgroundTaskStatus: { Available: 1, Restricted: 2 },
    BackgroundTaskResult: { Success: 'success', Failed: 'failed' },
    getStatusAsync: async () => os.status,
    registerTaskAsync: vi.fn(async (name: string, _opts: object) => void registered.add(name)),
    unregisterTaskAsync: vi.fn(async (name: string) => void registered.delete(name)),
  },
  notifications: {
    registerTaskAsync: vi.fn(async (name: string) => void registered.add(name)),
    unregisterTaskAsync: vi.fn(async (name: string) => void registered.delete(name)),
    getDevicePushTokenAsync: async () => {
      if (os.token instanceof Error) throw os.token;
      return { data: os.token };
    },
  },
};
const here = new URL('./background.ts', import.meta.url);
fakeNativeModule(here, 'expo-task-manager', os.taskManager);
fakeNativeModule(here, 'expo-background-task', os.backgroundTask);
fakeNativeModule(here, 'expo-notifications', os.notifications);

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
const app = vi.hoisted(() => ({
  appReady: vi.fn(async () => {}),
  replanReminders: vi.fn(async () => {}),
  syncNow: vi.fn(async () => {}),
  push: true,
  request: vi.fn(async (_m: string, _p: string, _b: object) => ({ kept: true }) as object),
  settings: null as SyncSettings | null,
}));
vi.mock('../startup', () => ({ appReady: app.appReady }));
vi.mock('../reminders/scheduler', () => ({ replanReminders: app.replanReminders }));
vi.mock('./engine', () => ({ syncNow: app.syncNow }));
vi.mock('./api', () => ({ checkServer: async () => ({ push: app.push }) }));
vi.mock('../../store/useSettingsStore', () => ({ useSettingsStore: { getState: () => ({ sync: app.settings }) } }));
vi.mock('./state', () => ({
  syncSettings: () => app.settings,
  sessionFor: () => ({ request: app.request }),
  saveSync: async (patch: Partial<SyncSettings>) => {
    if (app.settings) app.settings = { ...app.settings, ...patch };
  },
}));

const background = await import('./background');

const SETTINGS: SyncSettings = { server: 'https://sync.example.org', familyId: 'f', deviceId: 'd', lastSeq: 0, lastSyncedAt: null };

beforeEach(() => {
  vi.clearAllMocks();
  registered.clear();
  os.status = 1;
  os.token = 'fcm-token-1';
  app.push = true;
  app.settings = { ...SETTINGS };
});

describe('the tasks the system runs', () => {
  it('are defined when the bundle loads (headless launches render no screen)', () => {
    expect([...tasks.keys()]).toEqual(['subby-sync-periodic', 'subby-sync-push']);
  });

  it('sync, re-plan reminders and note the run for diagnostics', async () => {
    expect(await tasks.get('subby-sync-periodic')!()).toBe('success');
    expect(app.syncNow).toHaveBeenCalled();
    expect(app.replanReminders).toHaveBeenCalled();
    expect(app.settings?.lastBackground).toMatchObject({ via: 'periodic', ok: true });

    app.syncNow.mockRejectedValueOnce(new Error('offline'));
    await tasks.get('subby-sync-push')!();
    expect(app.settings?.lastBackground).toMatchObject({ via: 'push', ok: false });
    app.syncNow.mockRejectedValueOnce(new Error('offline'));
    expect(await tasks.get('subby-sync-periodic')!()).toBe('failed');
  });

  it('do nothing without sync set up', async () => {
    app.settings = null;
    await background.backgroundSync();
    expect(app.syncNow).not.toHaveBeenCalled();
  });
});

describe('setUpBackgroundSync', () => {
  it("registers the periodic task, the push task and this phone's push token", async () => {
    await background.setUpBackgroundSync();
    expect(os.backgroundTask.registerTaskAsync).toHaveBeenCalledWith('subby-sync-periodic', { minimumInterval: 15 });
    expect(os.notifications.registerTaskAsync).toHaveBeenCalledWith('subby-sync-push');
    expect(app.request).toHaveBeenCalledWith('PUT', '/v1/push/token', { token: 'fcm-token-1', platform: 'android' });
    expect(app.settings).toMatchObject({ push: true, pushToken: 'fcm-token-1' });
    expect(await background.backgroundStatus()).toBe('allowed, tasks: periodic + push');

    // The next start: everything in place, nothing sent again.
    await background.setUpBackgroundSync();
    expect(os.backgroundTask.registerTaskAsync).toHaveBeenCalledTimes(1);
    expect(app.request).toHaveBeenCalledTimes(1);
    // A new token is registered.
    os.token = 'fcm-token-2';
    await background.setUpBackgroundSync();
    expect(app.settings).toMatchObject({ pushToken: 'fcm-token-2' });
  });

  it("leaves the periodic task to the system when it's restricted", async () => {
    os.status = 2;
    await background.setUpBackgroundSync();
    expect(os.backgroundTask.registerTaskAsync).not.toHaveBeenCalled();
    expect(await background.backgroundStatus()).toBe('restricted by the system, tasks: push');
  });

  it('turns push off when the server stopped sending it, or keeps no token it refused', async () => {
    app.settings = { ...SETTINGS, push: true, pushToken: 'old' };
    app.push = false;
    await background.setUpBackgroundSync();
    expect(app.settings.push).toBe(false);
    expect(app.request).not.toHaveBeenCalled();

    // A server that can't send to this platform doesn't keep the token: asked again next time.
    app.push = true;
    app.request.mockResolvedValueOnce({ kept: false });
    await background.setUpBackgroundSync();
    expect(app.settings).toMatchObject({ push: false, pushToken: undefined });
  });

  it('without a token (no Play services) the server can’t wake this phone, but one registered before stays', async () => {
    os.token = new Error('no google-services.json');
    app.settings = { ...SETTINGS, push: true };
    await background.setUpBackgroundSync();
    expect(app.settings.push).toBe(false);

    app.settings = { ...SETTINGS, push: true, pushToken: 'registered-before' };
    await background.setUpBackgroundSync();
    expect(app.settings).toMatchObject({ push: true, pushToken: 'registered-before' });
  });

  it('does nothing before sync is set up', async () => {
    app.settings = null;
    await background.setUpBackgroundSync();
    expect(os.backgroundTask.registerTaskAsync).not.toHaveBeenCalled();
  });
});

describe('stopBackgroundSync', () => {
  it('unregisters both tasks when sync is turned off', async () => {
    await background.setUpBackgroundSync();
    await background.stopBackgroundSync();
    expect(registered.size).toBe(0);
    expect(await background.backgroundStatus()).toBe('allowed, tasks: none');
  });
});
