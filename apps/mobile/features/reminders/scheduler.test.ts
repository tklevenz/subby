import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REMINDERS, HOUR_MS, MINUTE_MS, type LogPayload, type ReminderSettings } from '@subby/shared';
import { setLocale } from '@subby/shared/i18n';
import { clearDb } from '../../test/memoryDb';
import { fakeNativeModule } from '../../test/fakeNative';

// The phone's notifications (`require`d lazily by the scheduler). Everything else is real: the database, the
// stores, the shared planner.
type Scheduled = { identifier: string; content: { title: string; body: string; data: Record<string, unknown> }; trigger: { date?: number; value?: number } };
const os = {
  scheduled: new Map<string, Scheduled>(),
  permission: { granted: true, canAskAgain: true },
  answer: true,
  channels: [] as string[],
};
const notifications = {
  AndroidImportance: { HIGH: 4 },
  SchedulableTriggerInputTypes: { DATE: 'date' },
  setNotificationHandler: vi.fn(),
  getPermissionsAsync: async () => os.permission,
  requestPermissionsAsync: vi.fn(async () => ({ granted: os.answer })),
  setNotificationChannelAsync: async (id: string) => void os.channels.push(id),
  getAllScheduledNotificationsAsync: async () => [...os.scheduled.values()],
  scheduleNotificationAsync: vi.fn(async (n: { identifier: string; content: Scheduled['content']; trigger: { date: number } }) => {
    os.scheduled.set(n.identifier, { identifier: n.identifier, content: n.content, trigger: n.trigger });
    return n.identifier;
  }),
  cancelScheduledNotificationAsync: async (id: string) => void os.scheduled.delete(id),
};
fakeNativeModule(new URL('./scheduler.ts', import.meta.url), 'expo-notifications', notifications);

vi.mock('../../db/client', async () => (await import('../../test/memoryDb')).memoryDb());
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, AppState: { addEventListener: () => ({ remove: () => {} }) } }));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() }, useFocusEffect: () => {} }));
vi.mock('expo-localization', () => ({ getLocales: () => [], getCalendars: () => [] }));
vi.mock('../photos', () => ({ deletePhoto: () => {} }));

const { db } = await import('../../db/client');
const { useChildStore } = await import('../../store/useChildStore');
const { useLogStore } = await import('../../store/useLogStore');
const { useSettingsStore } = await import('../../store/useSettingsStore');
const scheduler = await import('./scheduler');

setLocale('en');
const NOW = new Date('2026-11-28T12:00:00+01:00').getTime();

async function remind(patch: Partial<{ [K in keyof ReminderSettings]: Partial<ReminderSettings[K]> | boolean }>) {
  const r = { ...useSettingsStore.getState().reminders } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) r[k] = typeof v === 'boolean' ? v : { ...(r[k] as object), ...v };
  await useSettingsStore.getState().set('reminders', r as ReminderSettings);
}
async function child(name: string) {
  const c = await useChildStore.getState().addChild({ name, birthDate: '2026-05-01' });
  await useLogStore.getState().loadLogs(c.id);
  return c;
}
const logged = (payload: LogPayload, startedAt: number, endedAt?: number | null) => useLogStore.getState().addLog(payload, { startedAt, endedAt });
const ours = () => [...os.scheduled.values()].filter((n) => n.identifier.startsWith('kl:'));

beforeEach(async () => {
  clearDb(db as never);
  useChildStore.setState({ children: [] });
  useSettingsStore.setState({ reminders: DEFAULT_REMINDERS, clock: '24h', sync: null });
  os.scheduled.clear();
  os.permission = { granted: true, canAskAgain: true };
  os.answer = true;
  os.channels = [];
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

describe('planning reminders', () => {
  it('schedules a feed reminder from the last completed feed, for each child, on its channel', async () => {
    const ada = await child('Ada');
    await logged({ type: 'feed', method: 'bottle', amountMl: 120 }, NOW - HOUR_MS);
    const bo = await child('Bo');
    await logged({ type: 'feed', method: 'bottle', amountMl: 90 }, NOW - 2 * HOUR_MS);
    await remind({ feed: { enabled: true, intervalMin: 180 } });
    await scheduler.replanReminders();

    expect(ours().map((n) => [n.identifier, n.trigger.date, n.content.data]).sort()).toEqual([
      [`kl:feed:${ada.id}`, NOW + 2 * HOUR_MS, { childId: ada.id, entryId: null }],
      [`kl:feed:${bo.id}`, NOW + HOUR_MS, { childId: bo.id, entryId: null }],
    ].sort());
    const adas = os.scheduled.get(`kl:feed:${ada.id}`)!;
    expect(adas.content.title).toContain('Ada');
    expect(adas.content.body).toContain('11:00');
    expect(os.channels).toContain('reminders');
  });

  it('reads entries beyond the loaded child: a feed of the child not shown counts too', async () => {
    const ada = await child('Ada');
    await logged({ type: 'diaper', condition: 'wet' }, NOW - 30 * MINUTE_MS);
    await child('Bo'); // now the loaded one
    await remind({ diaper: { enabled: true, intervalMin: 120 } });
    await scheduler.replanReminders();
    expect(ours().map((n) => n.identifier)).toEqual([`kl:diaper:${ada.id}`]);
  });

  it('opens the entry of a forgotten timer, and plans no feed reminder while a feed runs', async () => {
    await child('Ada');
    await logged({ type: 'feed', method: 'bottle' }, NOW - 3 * HOUR_MS, NOW - 3 * HOUR_MS);
    const feed = await useLogStore.getState().startTimer({ type: 'feed', method: 'breast', timerSide: 'left', timerSideSince: NOW - 10 * MINUTE_MS }, NOW - 10 * MINUTE_MS);
    await remind({ feed: { enabled: true, intervalMin: 240 }, timers: { enabled: true } });
    await scheduler.replanReminders();
    expect(ours().map((n) => [n.identifier, n.trigger.date, n.content.data.entryId])).toEqual([[`kl:timer:${feed.id}`, NOW + 50 * MINUTE_MS, feed.id]]);
  });

  it("plans a medication from its latest dose, and says to check first when other phones can't wake this one", async () => {
    const ada = await child('Ada');
    await logged({ type: 'medication', name: 'Paracetamol', nextDoseIntervalMin: 360 }, NOW - 8 * HOUR_MS);
    await logged({ type: 'medication', name: 'paracetamol ', nextDoseIntervalMin: 360 }, NOW - 2 * HOUR_MS);
    await remind({ medication: { enabled: true } });
    await scheduler.replanReminders();
    const med = ours()[0]!;
    expect([med.identifier, med.trigger.date]).toEqual([`kl:med:${ada.id}:paracetamol`, NOW + 4 * HOUR_MS]);
    const plain = med.content.body;

    // Synced with another phone, but without push: that phone's dose may not be here yet.
    await useSettingsStore.getState().set('sync', { server: 's', familyId: 'f', deviceId: 'me', lastSeq: 0, lastSyncedAt: null, knownDevices: ['me', 'partner'] });
    await scheduler.replanReminders();
    expect(ours()[0]!.content.body).not.toBe(plain);
    // With push, the other phone's dose wakes this one: no need to say so.
    await useSettingsStore.getState().set('sync', { ...useSettingsStore.getState().sync!, push: true, pushToken: 't' });
    await scheduler.replanReminders();
    expect(ours()[0]!.content.body).toBe(plain);
  });

  it('cancels its own when paused or not allowed, leaving other notifications alone', async () => {
    await child('Ada');
    await logged({ type: 'feed', method: 'bottle' }, NOW - HOUR_MS);
    os.scheduled.set('kl-sync:inactive', { identifier: 'kl-sync:inactive', content: { title: '', body: '', data: {} }, trigger: {} });
    await remind({ feed: { enabled: true, intervalMin: 180 } });
    await scheduler.replanReminders();
    expect(ours()).toHaveLength(1);

    await remind({ enabled: false });
    await scheduler.replanReminders();
    expect(ours()).toEqual([]);
    await remind({ enabled: true });
    os.permission = { granted: false, canAskAgain: true };
    await scheduler.replanReminders();
    expect(ours()).toEqual([]);
    expect(os.scheduled.has('kl-sync:inactive')).toBe(true);
  });

  it('drops a reminder that no longer applies and replaces a moved one', async () => {
    const ada = await child('Ada');
    await logged({ type: 'feed', method: 'bottle' }, NOW - HOUR_MS);
    await logged({ type: 'diaper', condition: 'wet' }, NOW - HOUR_MS);
    await remind({ feed: { enabled: true, intervalMin: 180 }, diaper: { enabled: true, intervalMin: 180 } });
    await scheduler.replanReminders();
    await remind({ diaper: { enabled: false } });
    await logged({ type: 'feed', method: 'bottle' }, NOW - 10 * MINUTE_MS);
    await scheduler.replanReminders();
    expect(ours().map((n) => [n.identifier, n.trigger.date])).toEqual([[`kl:feed:${ada.id}`, NOW + 170 * MINUTE_MS]]);
  });
});

describe('re-planning', () => {
  it('waits for the writes to settle (debounced), runs one at a time, and runs a waiting one at once when asked', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await child('Ada');
    await logged({ type: 'feed', method: 'bottle' }, NOW - HOUR_MS);
    await remind({ feed: { enabled: true, intervalMin: 180 } });
    for (let i = 0; i < 5; i++) scheduler.scheduleReminderSync(1000);
    await vi.advanceTimersByTimeAsync(999);
    expect(notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1));

    // A background task re-plans now, and the debounced one waiting is dropped.
    scheduler.scheduleReminderSync(1000);
    await scheduler.replanReminders();
    await vi.advanceTimersByTimeAsync(2000);
    expect(notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(2);
  });

  it('keeps going after a failed re-plan', async () => {
    await child('Ada');
    await logged({ type: 'feed', method: 'bottle' }, NOW - HOUR_MS);
    await remind({ feed: { enabled: true, intervalMin: 180 } });
    notifications.scheduleNotificationAsync.mockRejectedValueOnce(new Error('system said no'));
    await scheduler.replanReminders();
    await scheduler.replanReminders();
    expect(ours()).toHaveLength(1);
  });
});

describe('permission', () => {
  it('asks only when the phone still can', async () => {
    os.permission = { granted: false, canAskAgain: true };
    expect(await scheduler.requestNotifications()).toBe(true);
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);

    os.permission = { granted: false, canAskAgain: false };
    expect(await scheduler.requestNotifications()).toBe(false);
    expect(await scheduler.notificationsBlocked()).toBe(true);
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);

    os.permission = { granted: true, canAskAgain: true };
    expect(await scheduler.requestNotifications()).toBe(true);
    expect(await scheduler.notificationsBlocked()).toBe(false);
    expect(await scheduler.notificationsAllowed()).toBe(true);
  });

  it('turning reminders on asks for permission only once a kind is set up', async () => {
    os.permission = { granted: false, canAskAgain: true };
    await remind({ enabled: false });
    await scheduler.setRemindersEnabled(true);
    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().reminders.enabled).toBe(true);

    await remind({ enabled: false, feed: { enabled: true } });
    await scheduler.setRemindersEnabled(true);
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    await scheduler.setRemindersEnabled(false);
    expect(useSettingsStore.getState().reminders).toMatchObject({ enabled: false, feed: { enabled: true } });
  });
});

describe('upcomingReminders', () => {
  it('lists our pending reminders, soonest first', async () => {
    const at = (id: string, trigger: Scheduled['trigger']) => os.scheduled.set(id, { identifier: id, content: { title: id, body: '', data: {} }, trigger });
    at('kl:feed:a', { date: NOW + 3 * HOUR_MS });
    at('kl:diaper:a', { value: NOW + HOUR_MS });
    at('kl-sync:inactive', { date: NOW });
    expect(await scheduler.upcomingReminders()).toEqual([
      { id: 'kl:diaper:a', title: 'kl:diaper:a', at: NOW + HOUR_MS },
      { id: 'kl:feed:a', title: 'kl:feed:a', at: NOW + 3 * HOUR_MS },
    ]);
  });
});
