// @vitest-environment happy-dom
import { join } from 'node:path';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REMINDERS, HOUR_MS } from '@subby/shared';
import { clearDb } from '../../test/memoryDb';
import { fakeNativeModule } from '../../test/fakeNative';

// The phone's notifications; the database, stores and planner are real.
type Tap = (res: { notification: { request: { content: { data: Record<string, unknown> } } } }) => Promise<void>;
const os = {
  scheduled: new Map<string, { identifier: string }>(),
  permission: { granted: true, canAskAgain: true },
  taps: [] as Tap[],
};
// A path from the package root: under happy-dom, `import.meta.url` is an http:// URL.
fakeNativeModule(join(process.cwd(), 'features/reminders/scheduler.ts'), 'expo-notifications', {
  AndroidImportance: { HIGH: 4 },
  SchedulableTriggerInputTypes: { DATE: 'date' },
  setNotificationHandler: () => {},
  getPermissionsAsync: async () => os.permission,
  setNotificationChannelAsync: async () => {},
  getAllScheduledNotificationsAsync: async () => [...os.scheduled.values()],
  scheduleNotificationAsync: async (n: { identifier: string }) => void os.scheduled.set(n.identifier, n),
  cancelScheduledNotificationAsync: async (id: string) => void os.scheduled.delete(id),
  addNotificationResponseReceivedListener: (l: Tap) => (os.taps.push(l), { remove: () => (os.taps = os.taps.filter((x) => x !== l)) }),
});

const rn = vi.hoisted(() => ({ appState: [] as ((s: string) => void)[] }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    addEventListener: (_: string, l: (s: string) => void) => (rn.appState.push(l), { remove: () => (rn.appState = rn.appState.filter((x) => x !== l)) }),
  },
}));
const router = vi.hoisted(() => ({ push: vi.fn() }));
// useFocusEffect: run on mount, like a screen that has focus.
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { router, useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]) };
});
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('expo-localization', () => ({ getLocales: () => [], getCalendars: () => [] }));
vi.mock('../../db/client', async () => (await import('../../test/memoryDb')).memoryDb());
vi.mock('../photos', () => ({ deletePhoto: () => {} }));

const { db } = await import('../../db/client');
const { useChildStore } = await import('../../store/useChildStore');
const { useLogStore } = await import('../../store/useLogStore');
const { useSettingsStore } = await import('../../store/useSettingsStore');
const { useNotificationsBlocked, useReminderSync } = await import('./scheduler');

const appGoes = (state: string) => act(() => rn.appState.forEach((l) => l(state)));
const tap = (data: Record<string, unknown>) => act(() => Promise.all(os.taps.map((l) => l({ notification: { request: { content: { data } } } }))).then(() => {}));
const ours = () => [...os.scheduled.keys()].filter((id) => id.startsWith('kl:'));

afterEach(cleanup);
beforeEach(() => {
  clearDb(db as never);
  os.scheduled.clear();
  os.permission = { granted: true, canAskAgain: true };
  os.taps = [];
  rn.appState = [];
  vi.clearAllMocks();
  useChildStore.setState({ children: [] });
  useLogStore.setState({ activeChildId: null, logs: [], loadedSince: 0, revision: 0 });
  useSettingsStore.setState({ reminders: { ...DEFAULT_REMINDERS, feed: { enabled: true, intervalMin: 180 } }, activeChildId: null, sync: null });
});

describe('useReminderSync', () => {
  it('plans once the app is ready, and again after each write and settings change', async () => {
    const ada = await useChildStore.getState().addChild({ name: 'Ada', birthDate: '2026-05-01' });
    await useLogStore.getState().loadLogs(ada.id);
    const { rerender } = renderHook(({ ready }) => useReminderSync(ready), { initialProps: { ready: false } });
    await act(() => useLogStore.getState().addLog({ type: 'feed', method: 'bottle' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(ours()).toEqual([]); // not before it's ready

    rerender({ ready: true });
    await waitFor(() => expect(ours()).toEqual([`kl:feed:${ada.id}`]));
    // A write (debounced, about a second).
    await act(() => useLogStore.getState().addLog({ type: 'diaper', condition: 'wet' }, { startedAt: Date.now() - HOUR_MS }));
    await act(() => useSettingsStore.getState().set('reminders', { ...useSettingsStore.getState().reminders, diaper: { enabled: true, intervalMin: 180 } }));
    await waitFor(() => expect(ours().sort()).toEqual([`kl:diaper:${ada.id}`, `kl:feed:${ada.id}`]));
  });

  it('switches to the child a reminder is about, and opens a forgotten timer', async () => {
    const ada = await useChildStore.getState().addChild({ name: 'Ada', birthDate: '2026-05-01' });
    renderHook(() => useReminderSync(true));
    await tap({ childId: ada.id, entryId: 'entry-1' });
    expect(useSettingsStore.getState().activeChildId).toBe(ada.id);
    expect(router.push).toHaveBeenCalledWith('/entry/entry-1');
    // A child deleted since: no switch. The removal message opens the Sync screen.
    await useSettingsStore.getState().set('activeChildId', null);
    await tap({ childId: 'deleted-child', route: '/sync' });
    expect(useSettingsStore.getState().activeChildId).toBeNull();
    expect(router.push).toHaveBeenLastCalledWith('/sync');
  });

  it("re-plans when the app comes back, and lets go of everything on unmount", async () => {
    const ada = await useChildStore.getState().addChild({ name: 'Ada', birthDate: '2026-05-01' });
    await useLogStore.getState().loadLogs(ada.id);
    await useLogStore.getState().addLog({ type: 'feed', method: 'bottle' });
    const { unmount } = renderHook(() => useReminderSync(true));
    await waitFor(() => expect(ours()).toHaveLength(1));
    os.scheduled.clear();
    appGoes('active');
    await waitFor(() => expect(ours()).toHaveLength(1), { timeout: 3000 });
    unmount();
    expect([rn.appState.length, os.taps.length]).toEqual([0, 0]);
  });
});

describe('useNotificationsBlocked', () => {
  it('reads whether notifications are blocked for good, again when the app comes back from the settings', async () => {
    os.permission = { granted: false, canAskAgain: false };
    const { result } = renderHook(() => useNotificationsBlocked());
    await waitFor(() => expect(result.current).toBe(true));
    os.permission = { granted: true, canAskAgain: true }; // allowed in the system settings
    appGoes('background');
    expect(result.current).toBe(true);
    appGoes('active');
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('is false when the phone can still ask', async () => {
    os.permission = { granted: false, canAskAgain: true };
    const { result } = renderHook(() => useNotificationsBlocked());
    await act(async () => {});
    expect(result.current).toBe(false);
  });
});
