import { create } from 'zustand';
import { eq } from 'drizzle-orm';
import { DEFAULT_FAMILY_ALERTS, DEFAULT_REMINDERS, type FamilyAlertSettings, type ReminderSettings, type ReviewPromptState, type UnitSystem } from '@subby/shared';
import type { DeviceLogEntry, LogSeen, RestoreFloor } from '@subby/shared/crypto';
import { db, schema } from '../db/client';
import { getCalendars, getLocales } from 'expo-localization';
import { applyLanguage, type LanguageChoice } from '../features/i18n';
import { regionalDefaults } from '../features/regional';

export type Settings = {
  units: UnitSystem;
  clock: '12h' | '24h';
  /** Device-local: the app's language, or the phone's. */
  language: LanguageChoice;
  activeChildId: string | null;
  /** Device-local: each caregiver picks their own notifications. */
  reminders: ReminderSettings;
  /** Device-local: notifications when another phone logs a sleep (not a reminder, so not under its switch). */
  familyAlerts: FamilyAlertSettings;
  /** Last Baby Buddy server used for import (the API key is never stored). */
  bbUrl: string | null;
  /** Home tile pinned to the top, per child id (default sleep). Set by long-pressing a tile. */
  homeTop: Record<string, HomeTile>;
  /** Device-local: pairs of overlapping sleeps (`SleepConflict.key`) the person chose to keep both of, so Home stops asking. */
  keptOverlaps: string[];
  /** Device-local sync state; null until sync is set up. Keys live in the keychain (features/sync/keystore). */
  sync: SyncSettings | null;
  /**
   * Device-local: the Home card suggesting sync (`ShareNudge`). When Home first had a child and no sync (the card
   * shows 3 days later), or `done` once dismissed or once sync was set up: it's shown at most once, ever.
   */
  shareNudge: number | 'done' | null;
  /**
   * Device-local: the store account's unlock is held by another phone and the Sync screen offered to move it here,
   * and the user said no. The holder's device id (`other` for a phone in another family): not offered again for it.
   */
  unlockOfferDeclined: string | null;
  /** Device-local: automatic backups into the app's storage (`features/autoBackup`); null until chosen. */
  autoBackup: AutoBackupSettings | null;
  /** Device-local: when the store's rating prompt may be asked for (`features/reviewPrompt`); null until the tabs first show. */
  reviewPrompt: ReviewPromptState | null;
};

export type AutoBackupSettings = {
  on: boolean;
  /** With a passphrase: the key derived from it is in SecureStore (`kl.autoBackupKey`), never the passphrase. */
  encrypted: boolean;
  /** When automatic backups were turned on (the Google check waits a few days for its first backup). */
  since: number;
  lastAt: number | null;
  /** Row counts and newest edit at the last backup: nothing changed, no new backup. */
  fingerprint: string | null;
  /** The last backup was too big for the phone's backup with photos (Google keeps 25 MB per app): it has none. */
  photosLeftOut: boolean;
};

export type SyncSettings = {
  server: string;
  familyId: string;
  deviceId: string;
  /** Last server sequence number pulled. */
  lastSeq: number;
  lastSyncedAt: number | null;
  /** Display names of the family's phones by device id (synced encrypted as `device` records). */
  names?: Record<string, string>;
  /** The version of each name taken (`applyDeviceNames`), so an older one is never applied over it. */
  nameVersions?: Record<string, { updatedAt: number; deviceId: string }>;
  /** Each phone's `installTag`, only as published on its own `device` record (`formerSelves`). */
  tags?: Record<string, string>;
  /** Devices this phone has already seen in the family, to point out new ones. */
  knownDevices?: string[];
  /** Whether the server wakes this phone with push when others write (hosted Subby Sync does). */
  push?: boolean;
  /**
   * Joined with this phone's own data kept: the first run pulls before it pushes, so rows the family already has
   * (the same version) are taken from the server instead of pushed back, then forgets the photo references of what's
   * left to push (they belong to another family, or none). Cleared once that pull is complete.
   */
  merging?: boolean;
  /** The family this phone's photo references belong to; differs (or is missing) after moving to another family. */
  photosFamily?: string;
  /** The push token (FCM on Android) last registered with the server (re-registered when it changes). */
  pushToken?: string;
  /** How far this phone has verified the device log, so a server can't serve an older one (`assertLogContinues`). */
  logSeen?: LogSeen;
  /** The device log as this phone verified it, to give back what a server restored from a backup lost. */
  log?: DeviceLogEntry[];
  /** The server's count of restores from a backup last seen (`PullResponse.restored`); a change means sync everything again. */
  restoreGen?: number;
  /** What restores left: old-key records past their seq can't be genuine (`belowFloors`). */
  floors?: RestoreFloor[];
  /** Every old epoch up to this one was pulled to its end here: anything new in them is refused (`pulledEpochs`). */
  pulledEpochs?: number;
  /** When this phone last synced everything again after a restore (`resyncAfterRestore`, at most every 6 hours). */
  resyncedAt?: number;
  /** When this phone started syncing with this family (set up, joined or recovered). */
  since?: number;
  /** The Home card suggesting a recovery key was dismissed (per family: joining another one shows it again). */
  recoveryNudgeDismissed?: boolean;
  /** This phone was told (once) that another phone removed it from the family. */
  removedNotified?: boolean;
  /** The last sync run started by the system in the background (diagnostics: whether it ever runs on this phone). */
  lastBackground?: { at: number; via: 'periodic' | 'push'; ok: boolean };
};

export type HomeTile = 'sleep' | 'feed' | 'diaper';

const DEFAULTS: Settings = {
  units: 'metric',
  clock: '24h',
  language: 'system',
  activeChildId: null,
  reminders: DEFAULT_REMINDERS,
  familyAlerts: DEFAULT_FAMILY_ALERTS,
  bbUrl: null,
  homeTop: {},
  keptOverlaps: [],
  sync: null,
  shareNudge: null,
  unlockOfferDeclined: null,
  autoBackup: null,
  reviewPrompt: null,
};

interface SettingsState extends Settings {
  hydrated: boolean;
  hydrate: () => Promise<void>;
  set: <K extends keyof Settings>(key: K, value: Settings[K]) => Promise<void>;
}

export const useSettingsStore = create<SettingsState>((setState) => ({
  ...DEFAULTS,
  hydrated: false,

  hydrate: async () => {
    const rows = await db.select().from(schema.settingsTable);
    const stored = Object.fromEntries(rows.map((r) => [r.key, r.value])) as Partial<Settings>;
    // The dogfooding sync event log (until versionCode 10) left its row on those phones.
    if ('debugSyncLog' in stored) {
      delete (stored as Record<string, unknown>).debugSyncLog;
      await db.delete(schema.settingsTable).where(eq(schema.settingsTable.key, 'debugSyncLog'));
    }
    // Nested defaults, so reminder kinds added later get their defaults too.
    const reminders = { ...DEFAULTS.reminders, ...stored.reminders };
    // `nights` (a separate bedtime switch until 2026-12-06) is gone: the sleep switch covers bedtime now.
    const { nights: _nights, ...storedAlerts } = (stored.familyAlerts ?? {}) as Partial<Settings['familyAlerts']> & { nights?: boolean };
    const familyAlerts = { ...DEFAULTS.familyAlerts, ...storedAlerts };
    applyLanguage(stored.language ?? DEFAULTS.language);
    // Units and clock start as the phone's, then stay as stored (a trip abroad doesn't flip them).
    const regional: Partial<Settings> = {};
    if (stored.units === undefined || stored.clock === undefined) {
      const phone = regionalDefaults({
        measurementSystem: getLocales()[0]?.measurementSystem,
        uses24hourClock: getCalendars()[0]?.uses24hourClock,
      });
      if (stored.units === undefined) regional.units = phone.units;
      if (stored.clock === undefined) regional.clock = phone.clock;
      for (const [key, value] of Object.entries(regional)) {
        await db.insert(schema.settingsTable).values({ key, value }).onConflictDoNothing();
      }
    }
    setState({ ...DEFAULTS, ...regional, ...stored, reminders, familyAlerts, hydrated: true });
  },

  set: async (key, value) => {
    // Memory first: a read-modify-write that starts before this write finishes (e.g. two quick saveSync
    // calls) must already see the new value, or it writes the old one back.
    setState({ [key]: value } as Partial<Settings>);
    if (key === 'language') applyLanguage((value ?? DEFAULTS.language) as LanguageChoice);
    if (value === null) {
      // The column is NOT NULL: a cleared setting is a missing row, which hydrates back to its default.
      await db.delete(schema.settingsTable).where(eq(schema.settingsTable.key, key));
    } else {
      await db
        .insert(schema.settingsTable)
        .values({ key, value })
        .onConflictDoUpdate({ target: schema.settingsTable.key, set: { value } });
    }
  },
}));
