import { Platform } from 'react-native';
import { errorMessage } from './errorMessage';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import * as Application from 'expo-application';
import { and, count, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { db, dbEncrypted, schema } from '../db/client';
import { useSettingsStore } from '../store/useSettingsStore';
import { TIMED_LOG_TYPES, activeReminderCount, MINUTE_MS } from '@subby/shared';
import { notificationsAllowed, remindersAvailable } from './reminders/scheduler';
import { isOfficialServer } from './sync/api';
import { useSyncStore } from './sync/state';
import { useAccessStore } from './sync/access';
import { backgroundStatus } from './sync/background';
import { autoBackupNeedsKey, autoBackupTaskRegistered } from './autoBackup';
import { googleBackup } from '../modules/subby-backup';
import type { AutoBackupSettings } from '../store/useSettingsStore';

const when = (ms: number | null | undefined, now: number) => {
  if (!ms) return 'never';
  const mins = Math.round((now - ms) / MINUTE_MS);
  const ago = mins < 1 ? 'just now' : mins < 120 ? `${mins} min ago` : mins < 48 * 60 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} days ago`;
  return `${new Date(ms).toISOString()} (${ago})`;
};

const safely = async <T,>(f: () => Promise<T>, fallback: string): Promise<T | string> => {
  try {
    return await f();
  } catch (e) {
    return `${fallback} (${errorMessage(e)})`;
  }
};

/**
 * A plain-text report for support (LAUNCH.md S7): the app, the phone's system, sync and reminders, and counts.
 * Nothing personal: no names, no entries, no ids, no server address unless it's the official one. Only ever shown
 * to the person, who decides whether to send it; the app never sends it by itself.
 */
export async function diagnostics(now = Date.now()): Promise<string> {
  const s = useSettingsStore.getState();
  const sync = useSyncStore.getState();
  const access = useAccessStore.getState().entitlement;
  const env = Constants.executionEnvironment === ExecutionEnvironment.StoreClient ? 'Expo Go' : __DEV__ ? 'development build' : 'release build';
  const [children] = await db.select({ n: count() }).from(schema.childrenTable).where(eq(schema.childrenTable.isDeleted, false));
  const [logs] = await db.select({ n: count() }).from(schema.logsTable).where(eq(schema.logsTable.isDeleted, false));
  const [running] = await db.select({ n: count() }).from(schema.logsTable).where(and(eq(schema.logsTable.isDeleted, false), isNull(schema.logsTable.endedAt), inArray(schema.logsTable.logType, [...TIMED_LOG_TYPES])));
  const [childPhotos] = await db.select({ n: count() }).from(schema.childrenTable).where(and(eq(schema.childrenTable.isDeleted, false), isNotNull(schema.childrenTable.photoUri)));

  const lines = [
    `Subby ${Constants.expoConfig?.version ?? '?'} (${Application.nativeBuildVersion ?? '?'}, ${env})`,
    `${Platform.OS === 'ios' ? 'iOS' : 'Android'} ${Platform.Version}`,
    `Report made ${new Date(now).toISOString()}, time zone UTC${utcOffset(now)}`,
    '',
    `Children: ${children?.n ?? 0}, entries: ${logs?.n ?? 0} (timers running: ${running?.n ?? 0}), child photos: ${childPhotos?.n ?? 0}`,
    `Database: ${dbEncrypted ? 'encrypted' : 'not encrypted (Expo Go)'}`,
    `Units: ${s.units}, clock: ${s.clock}`,
    `Reminders: ${!remindersAvailable ? 'not in this build' : s.reminders.enabled ? `on, ${activeReminderCount(s.reminders)} active` : 'off'}, notifications ${remindersAvailable ? ((await safely(notificationsAllowed, 'unknown')) === true ? 'allowed' : 'not allowed') : '-'}`,
    `Background sync: ${await safely(backgroundStatus, 'unknown')}`,
    autoBackupLine(s.autoBackup, now),
    `Automatic backup task: ${await safely(async () => ((await autoBackupTaskRegistered()) ? 'registered' : 'not registered'), 'unknown')}`,
    googleBackupLine(now),
    '',
  ];
  if (!s.sync) {
    lines.push('Sync: off');
  } else {
    lines.push(
      `Sync: ${sync.phase}${sync.progress ? ` (${sync.progress.label})` : ''}, server: ${isOfficialServer(s.sync.server) ? 'Subby Sync' : 'own server'}`,
      `Last synced: ${when(s.sync.lastSyncedAt, now)}`,
      `Last background run: ${s.sync.lastBackground ? `${when(s.sync.lastBackground.at, now)}, ${s.sync.lastBackground.via}, ${s.sync.lastBackground.ok ? 'ok' : 'failed'}` : 'none yet'}`,
      `Last error: ${sync.lastError ? `${sync.lastError.message}, ${when(sync.lastError.at, now)}` : 'none since the app started'}`,
      `Waiting to upload: ${sync.pending}${sync.tooLarge ? `, too large for the server: ${sync.tooLarge}` : ''}`,
      `Clock: ${sync.clockOff === null ? 'ok' : `${Math.round(sync.clockOff / 60_000)} min ${sync.clockOff > 0 ? 'ahead' : 'behind'}`}`,
      `Pulled up to: ${s.sync.lastSeq}${s.sync.restoreGen ? `, server restores seen: ${s.sync.restoreGen}` : ''}`,
      `Phones in the family: ${sync.members.length}, recovery key: ${sync.hasRecovery ? 'yes' : 'no'}`,
      `Push: ${s.sync.push ? (s.sync.pushToken ? 'on, registered' : 'on, not registered') : 'off'}`,
      `Syncing since: ${when(s.sync.since, now)}`,
    );
    if (access) {
      lines.push(`Access: ${access.access}, tier: ${access.tier}, limit: ${access.deviceLimit ?? 'none'}, devices: ${access.devices.map((d) => d.access).join(', ')}`);
      if (access.photoLimit) lines.push(`Photos on the server: ${Math.round(access.photoBytes / 1e6)} of ${Math.round(access.photoLimit / 1e6)} MB`);
    }
  }
  return lines.join('\n');
}

function utcOffset(now: number) {
  const m = -new Date(now).getTimezoneOffset();
  const sign = m < 0 ? '-' : '+';
  const a = Math.abs(m);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

function autoBackupLine(a: AutoBackupSettings | null, now: number) {
  if (!a) return 'Automatic backup: never set up';
  if (!a.on) return 'Automatic backup: off';
  const state = autoBackupNeedsKey(a) ? 'waiting for the passphrase' : a.encrypted ? 'encrypted' : 'not encrypted';
  return `Automatic backup: on, ${state}, last ${when(a.lastAt, now)}${a.photosLeftOut ? ', photos left out (too big)' : ''}`;
}

function googleBackupLine(now: number) {
  if (!googleBackup) return 'Google backup: -';
  try {
    const s = googleBackup.status();
    return `Google backup: last ${when(s.lastBackupAt, now)}, restored ${when(s.restoredAt, now)}${s.quotaExceededAt ? `, too big ${when(s.quotaExceededAt, now)}` : ''}`;
  } catch {
    return 'Google backup: unknown';
  }
}
