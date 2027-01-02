import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEntry } from '@subby/shared';

vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
vi.mock('expo-localization', () => ({ getLocales: () => [], getCalendars: () => [] }));
const phone = vi.hoisted(() => ({
  appState: 'active',
  available: true,
  requestReview: vi.fn(async () => {}),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Linking: { openURL: vi.fn() },
  AppState: {
    get currentState() {
      return phone.appState;
    },
    addEventListener: () => ({ remove: () => {} }),
  },
}));
vi.mock('expo-router', () => ({ useFocusEffect: () => {} }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '1.0.3' } } }));
vi.mock('./optionalModule', () => ({
  optionalModule: () => ({ isAvailableAsync: async () => phone.available, requestReview: phone.requestReview }),
}));
vi.mock('./sync/engine', () => ({ requestSync: vi.fn(), noChildLeft: vi.fn() }));
vi.mock('./photos', () => ({ deletePhoto: () => {} }));

const { db } = await import('../db/client');
const { clearDb } = await import('../test/memoryDb');
const { useSettingsStore } = await import('../store/useSettingsStore');
const { useLogStore } = await import('../store/useLogStore');
const { useSheetStore } = await import('../store/useSheetStore');
const { maybeAskForReview } = await import('./reviewPrompt');

const at = (d: number, h = 12) => new Date(2027, 0, d, h).getTime();
const diaper = (startedAt: number): LogEntry => ({
  id: `0190a000-0000-7000-8000-${String(startedAt).slice(-12)}`,
  childId: '0190a000-0000-7000-8000-000000000000',
  logType: 'diaper',
  startedAt,
  endedAt: null,
  updatedAt: startedAt,
  isDeleted: false,
  syncStatus: 'synced',
  importRef: null,
  createdBy: null,
  payload: { type: 'diaper', condition: 'wet' },
});

beforeEach(async () => {
  clearDb(db);
  await useSettingsStore.getState().hydrate();
  await useSettingsStore.getState().set('reviewPrompt', { since: at(1), askedAt: null, askedVersion: null });
  useLogStore.setState({ logs: [diaper(at(8, 8)), diaper(at(9, 8)), diaper(at(10, 8))] });
  useSheetStore.setState({ sheet: null });
  phone.appState = 'active';
  phone.available = true;
  phone.requestReview.mockClear();
});

describe('maybeAskForReview', () => {
  it('asks once, notes it for this version and keeps it across a restart', async () => {
    await maybeAskForReview(at(10, 14));
    expect(phone.requestReview).toHaveBeenCalledTimes(1);
    await maybeAskForReview(at(11, 14));
    expect(phone.requestReview).toHaveBeenCalledTimes(1);
    await useSettingsStore.getState().hydrate();
    expect(useSettingsStore.getState().reviewPrompt).toEqual({ since: at(1), askedAt: at(10, 14), askedVersion: '1.0.3' });
  });

  it('not at night, with a sheet open, in the background, or with little use', async () => {
    await maybeAskForReview(at(10, 22));
    useSheetStore.setState({ sheet: { kind: 'diaper' } });
    await maybeAskForReview(at(10, 14));
    useSheetStore.setState({ sheet: null });
    phone.appState = 'background';
    await maybeAskForReview(at(10, 14));
    phone.appState = 'active';
    useLogStore.setState({ logs: [diaper(at(10, 8))] });
    await maybeAskForReview(at(10, 14));
    expect(phone.requestReview).not.toHaveBeenCalled();
  });

  it('on TestFlight (no prompt there), nothing is noted', async () => {
    phone.available = false;
    await maybeAskForReview(at(10, 14));
    expect(phone.requestReview).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().reviewPrompt?.askedAt).toBeNull();
  });
});
