import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '@subby/shared/i18n';
import { DAY_MS } from '@subby/shared';

const notifications = vi.hoisted(() => ({
  AndroidImportance: { DEFAULT: 3 },
  SchedulableTriggerInputTypes: { DATE: 'date' },
  setNotificationChannelAsync: vi.fn(async (_id: string, _channel: object) => {}),
  scheduleNotificationAsync: vi.fn(async (_n: { identifier: string; content: { body: string }; trigger: { date: number } }) => 'id'),
  cancelScheduledNotificationAsync: vi.fn(async (_id: string) => {}),
}));
vi.mock('../reminders/scheduler', () => ({ Notifications: notifications }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

const { cancelInactivityWarning, planInactivityWarning } = await import('./inactivity');
setLocale('en');
const NOW = new Date('2026-11-28T12:00:00+01:00').getTime();

beforeEach(async () => {
  vi.clearAllMocks();
  await cancelInactivityWarning();
});

describe('the inactivity warning', () => {
  it('is planned a month before the family would be deleted, naming the day', async () => {
    await planInactivityWarning(365, NOW);
    const [n] = notifications.scheduleNotificationAsync.mock.calls[0]!;
    expect(n.identifier).toBe('kl-sync:inactive');
    expect(n.trigger.date).toBe(NOW + 335 * DAY_MS);
    expect(n.content.body).toContain('November 28, 2027');
    expect(notifications.setNotificationChannelAsync).toHaveBeenCalled();
  });

  it('is pushed back at most once a day', async () => {
    await planInactivityWarning(365, NOW);
    await planInactivityWarning(365, NOW + 3600_000);
    expect(notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    await planInactivityWarning(365, NOW + DAY_MS);
    expect(notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(2);
    expect(notifications.scheduleNotificationAsync.mock.calls[1]![0].trigger.date).toBe(NOW + DAY_MS + 335 * DAY_MS);
  });

  it('is cancelled on a server that keeps families, and planned again after turning sync off and on', async () => {
    await planInactivityWarning(365, NOW);
    await planInactivityWarning(null, NOW);
    expect(notifications.cancelScheduledNotificationAsync).toHaveBeenCalledWith('kl-sync:inactive');
    await planInactivityWarning(365, NOW);
    expect(notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(2);
  });
});
