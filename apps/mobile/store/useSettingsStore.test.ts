import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getLocale } from '@subby/shared/i18n';
import { clearDb } from '../test/memoryDb';

vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
const phone = vi.hoisted(() => ({
  locale: { languageTag: 'en-US', measurementSystem: 'us' as 'us' | 'metric' },
  calendar: { uses24hourClock: false },
}));
vi.mock('expo-localization', () => ({ getLocales: () => [phone.locale], getCalendars: () => [phone.calendar] }));

const { db, schema } = await import('../db/client');
const { useSettingsStore } = await import('./useSettingsStore');

const store = () => useSettingsStore.getState();
const stored = () => Object.fromEntries(db.select().from(schema.settingsTable).all().map((r) => [r.key, r.value]));
const initial = { ...useSettingsStore.getState() };

beforeEach(() => {
  clearDb(db as never);
  useSettingsStore.setState(initial, true);
  phone.locale = { languageTag: 'en-US', measurementSystem: 'us' };
  phone.calendar = { uses24hourClock: false };
});

describe('hydrate', () => {
  it("starts with the phone's units and clock, then keeps them when the phone's change", async () => {
    await store().hydrate();
    expect(store()).toMatchObject({ units: 'imperial', clock: '12h', hydrated: true });
    expect(stored()).toEqual({ units: 'imperial', clock: '12h' });

    // A trip abroad: the phone now says metric and 24-hour.
    phone.locale = { languageTag: 'de-DE', measurementSystem: 'metric' };
    phone.calendar = { uses24hourClock: true };
    useSettingsStore.setState(initial, true);
    await store().hydrate();
    expect(store()).toMatchObject({ units: 'imperial', clock: '12h' });
  });

  it('fills in reminder and alert settings added after they were stored', async () => {
    db.insert(schema.settingsTable).values([
      { key: 'reminders', value: { enabled: false, feed: { enabled: true, intervalMin: 120 } } },
      { key: 'familyAlerts', value: { enabled: true, nights: false } },
    ]).run();
    await store().hydrate();
    expect(store().reminders).toMatchObject({ enabled: false, feed: { enabled: true, intervalMin: 120 }, diaper: { enabled: false, intervalMin: 180 } });
    expect(store().familyAlerts).toEqual({ enabled: true, wakeUps: true, medications: false });
  });

  it('removes the old dogfooding sync log row', async () => {
    db.insert(schema.settingsTable).values({ key: 'debugSyncLog', value: ['…'] }).run();
    await store().hydrate();
    expect(stored()).not.toHaveProperty('debugSyncLog');
    expect(store()).not.toHaveProperty('debugSyncLog');
  });

  it('applies the stored language, or the phone’s', async () => {
    phone.locale = { languageTag: 'nl-NL', measurementSystem: 'metric' };
    await store().hydrate();
    expect(getLocale()).toBe('nl');
    db.insert(schema.settingsTable).values({ key: 'language', value: 'fr' }).run();
    await store().hydrate();
    expect(getLocale()).toBe('fr');
  });
});

describe('set', () => {
  it('updates memory before the database, so a read right after sees the new value', async () => {
    const write = store().set('homeTop', { c1: 'feed' });
    expect(store().homeTop).toEqual({ c1: 'feed' });
    await write;
    expect(stored().homeTop).toEqual({ c1: 'feed' });
    await store().set('homeTop', { c1: 'diaper' });
    expect(stored().homeTop).toEqual({ c1: 'diaper' });
  });

  it('deletes the row for a cleared setting, which hydrates back to its default', async () => {
    await store().set('bbUrl', 'https://bb.example');
    await store().set('bbUrl', null);
    expect(stored()).not.toHaveProperty('bbUrl');
    await store().hydrate();
    expect(store().bbUrl).toBeNull();
  });

  it('switches the language right away', async () => {
    await store().set('language', 'de');
    expect(getLocale()).toBe('de');
    await store().set('language', 'system');
    expect(getLocale()).toBe('en');
  });
});
