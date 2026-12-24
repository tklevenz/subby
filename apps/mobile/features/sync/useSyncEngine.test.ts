// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale, t } from '@subby/shared/i18n';
import type { SyncSettings } from '../../store/useSettingsStore';

type Button = { text: string; onPress?: () => void };
const rn = vi.hoisted(() => ({
  alert: vi.fn((_title: string, _body: string, _buttons: Button[]) => {}),
  appState: [] as ((s: string) => void)[],
}));
vi.mock('react-native', () => ({
  Alert: { alert: rn.alert },
  AppState: {
    addEventListener: (_: string, l: (s: string) => void) => (rn.appState.push(l), { remove: () => (rn.appState = rn.appState.filter((x) => x !== l)) }),
  },
}));
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('expo-router', () => ({ router }));
const engine = vi.hoisted(() => ({ requestSync: vi.fn(), syncBeforeSuspend: vi.fn(async () => {}), pendingCount: vi.fn(async () => 3) }));
vi.mock('./engine', () => engine);
const live = vi.hoisted(() => ({ openLive: vi.fn(async (_onChange: () => void) => {}), closeLive: vi.fn() }));
vi.mock('./live', () => live);
const background = vi.hoisted(() => ({ setUpBackgroundSync: vi.fn(async () => {}), stopBackgroundSync: vi.fn(async () => {}) }));
vi.mock('./background', () => background);
// The stores, as plain state (their own tests cover what they do).
vi.mock('../../store/useSettingsStore', async () => ({ useSettingsStore: (await import('zustand')).create(() => ({ sync: null as SyncSettings | null })) }));
vi.mock('../../store/useLogStore', async () => ({ useLogStore: (await import('zustand')).create(() => ({ revision: 0, writeRevision: 0 })) }));
vi.mock('../../store/useChildStore', async () => ({ useChildStore: (await import('zustand')).create(() => ({ children: [] as object[], writeRevision: 0 })) }));
vi.mock('./access', async () => ({
  useAccessStore: (await import('zustand')).create(() => ({ entitlement: null as { access: string } | null })),
}));
vi.mock('./state', async () => ({
  useSyncStore: (await import('zustand')).create(() => ({ phase: 'off', newDevices: [] as string[], pending: 0 })),
}));

const { useSettingsStore } = await import('../../store/useSettingsStore');
const { useLogStore } = await import('../../store/useLogStore');
const { useChildStore } = await import('../../store/useChildStore');
const { useSyncStore } = await import('./state');
const { useAccessStore } = await import('./access');
const { useSyncEngine } = await import('./useSyncEngine');

setLocale('en');
const SYNC = { server: 's', familyId: 'f', deviceId: 'me', lastSeq: 0, lastSyncedAt: null, names: { p2: 'grandma’s phone' } } as SyncSettings;
const appGoes = (state: string) => act(() => rn.appState.forEach((l) => l(state)));
const flush = () => act(async () => {});

beforeEach(() => {
  vi.clearAllMocks();
  rn.appState = [];
  useSettingsStore.setState({ sync: SYNC });
  useSyncStore.setState({ phase: 'off', newDevices: [], pending: 0 });
});

// Testing Library unmounts on its own only with the runner's globals on; they're off here.
afterEach(cleanup);

describe('useSyncEngine', () => {
  it('starts syncing once the app is ready: a run, the live socket, the background tasks', async () => {
    const { rerender } = renderHook(({ ready }) => useSyncEngine(ready), { initialProps: { ready: false } });
    expect(engine.requestSync).not.toHaveBeenCalled();
    rerender({ ready: true });
    await flush();
    expect(engine.requestSync).toHaveBeenCalledWith(0);
    expect(useSyncStore.getState()).toMatchObject({ phase: 'idle', pending: 3 });
    expect(background.setUpBackgroundSync).toHaveBeenCalled();
    // A live notification asks for a run, soon.
    live.openLive.mock.calls[0]![0]();
    expect(engine.requestSync).toHaveBeenLastCalledWith(300);
  });

  it('does nothing before sync is set up, and starts when it is', async () => {
    useSettingsStore.setState({ sync: null });
    renderHook(() => useSyncEngine(true));
    await flush();
    expect(engine.requestSync).not.toHaveBeenCalled();
    act(() => useSettingsStore.setState({ sync: SYNC }));
    expect(engine.requestSync).toHaveBeenCalledWith(0);
    expect(live.openLive).toHaveBeenCalled();
  });

  it('asks for a run after every write, debounced by the engine', async () => {
    renderHook(() => useSyncEngine(true));
    engine.requestSync.mockClear();
    act(() => useLogStore.setState({ revision: 1, writeRevision: 1 }));
    act(() => useChildStore.setState({ children: [{} as never], writeRevision: 1 }));
    expect(engine.requestSync.mock.calls).toEqual([[], []]);
    act(() => useLogStore.setState({ writeRevision: 1 })); // no change
    expect(engine.requestSync).toHaveBeenCalledTimes(2);
  });

  it('asks for a run when a read-only device gets unlocked outside a run (a purchase the store check sent)', () => {
    renderHook(() => useSyncEngine(true));
    act(() => useAccessStore.setState({ entitlement: { access: 'readOnly' } as never }));
    engine.requestSync.mockClear();
    act(() => useAccessStore.setState({ entitlement: { access: 'readOnly' } as never })); // still read-only
    expect(engine.requestSync).not.toHaveBeenCalled();
    act(() => useAccessStore.setState({ entitlement: { access: 'paid' } as never }));
    expect(engine.requestSync).toHaveBeenCalledWith(0);
    engine.requestSync.mockClear();
    act(() => useAccessStore.setState({ entitlement: null })); // sync turned off: forgotten, not unlocked
    act(() => useAccessStore.setState({ entitlement: { access: 'trial' } as never }));
    expect(engine.requestSync).not.toHaveBeenCalled();
  });

  it('asks for none when the stores only reload (a run applied something, another child, older entries)', () => {
    renderHook(() => useSyncEngine(true));
    engine.requestSync.mockClear();
    act(() => useLogStore.setState((s) => ({ revision: s.revision + 1 })));
    act(() => useChildStore.setState({ children: [{} as never, {} as never] }));
    expect(engine.requestSync).not.toHaveBeenCalled();
  });

  it('stops the socket and the background tasks when sync is turned off', () => {
    renderHook(() => useSyncEngine(true));
    act(() => useSettingsStore.setState({ sync: null }));
    expect(live.closeLive).toHaveBeenCalled();
    expect(background.stopBackgroundSync).toHaveBeenCalled();
  });

  it('runs a waiting sync at once when the app leaves the foreground, and starts again when it comes back', () => {
    renderHook(() => useSyncEngine(true));
    engine.requestSync.mockClear();
    appGoes('background');
    expect(engine.syncBeforeSuspend).toHaveBeenCalled();
    expect(live.closeLive).toHaveBeenCalled();
    appGoes('active');
    expect(engine.requestSync).toHaveBeenCalledWith(0);
  });

  it('says once which phones joined that this one didn’t add, after the sync that brought their names', () => {
    renderHook(() => useSyncEngine(true));
    act(() => useSyncStore.setState({ phase: 'syncing', newDevices: ['p2', 'p3'] }));
    expect(rn.alert).not.toHaveBeenCalled();
    act(() => useSyncStore.setState({ phase: 'idle' }));
    const [title, body, buttons] = rn.alert.mock.calls[0]!;
    expect(title).toBe(t('sync.newPhone.title'));
    // Capitalized: it may open the sentence.
    expect(body).toContain('Grandma’s phone');
    expect(body).toContain(t('sync.newPhone.unnamed'));
    expect(useSyncStore.getState().newDevices).toEqual([]);
    act(() => useSyncStore.setState({ phase: 'idle' }));
    expect(rn.alert).toHaveBeenCalledTimes(1);
    buttons[1]!.onPress!();
    expect(router.push).toHaveBeenCalledWith('/sync');
  });

  it('lets go of everything on unmount', () => {
    const { unmount } = renderHook(() => useSyncEngine(true));
    unmount();
    engine.requestSync.mockClear();
    act(() => useLogStore.setState({ writeRevision: 99 }));
    expect(engine.requestSync).not.toHaveBeenCalled();
    expect(rn.appState).toEqual([]);
    expect(live.closeLive).toHaveBeenCalled();
  });
});
