import { useEffect } from 'react';
import { AppState } from 'react-native';
import { create } from 'zustand';
import * as SecureStore from 'expo-secure-store';
import { Directory, File, Paths } from 'expo-file-system';
import { count, max } from 'drizzle-orm';
import { DAY_MS, HOUR_MS } from '@subby/shared';
import { backupKeyFromText, backupKeyToText, deriveBackupKey, type BackupKey } from '@subby/shared/domain/backup';
import type * as BackgroundTaskModule from 'expo-background-task';
import type * as TaskManagerModule from 'expo-task-manager';
import { db, schema } from '../db/client';
import { useSettingsStore, type AutoBackupSettings } from '../store/useSettingsStore';
import { buildBackup } from './backup';
import { optionalModule } from './optionalModule';

/**
 * Automatic backups (LAUNCH.md P5): the same file as a manual backup, written into the app's own storage, where the
 * phone's backup takes it (Google's on Android, through our backup rules; iCloud's on iOS). After changes when the
 * app goes to the background (at most hourly), when it opens (if the last is a day old) and from a daily background
 * task. With a passphrase, only the key derived from it is kept, so none of these need it.
 */

/** Frozen: the folder and names are what a restored phone looks for, and what the Android backup rules include. */
export const AUTO_BACKUP_DIR = 'backups';
const NAME = 'subby-auto';
/** Frozen: background task names. */
export const AUTO_BACKUP_TASK = 'subby-auto-backup';
/** Frozen SecureStore key. Not "this device only": an iCloud restore brings the database back, and this with it. */
const KEY = 'kl.autoBackupKey';
const KEY_OPTIONS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

/** Google's backup keeps 25 MB per app and skips the app entirely past it: bigger than this, photos stay out. */
export const AUTO_BACKUP_MAX_BYTES = 20 * 1024 ** 2;
/** Leaving the app backs up what changed, at most this often. */
export const AFTER_CHANGES_MS = HOUR_MS;
/** Opening the app, or the background task: a backup if the last one is this old (and something changed). */
export const DAILY_MS = DAY_MS;

const TaskManager = optionalModule(() => require('expo-task-manager') as typeof TaskManagerModule, 'expo-go');
const BackgroundTask = optionalModule(() => require('expo-background-task') as typeof BackgroundTaskModule, 'expo-go');

type Ext = 'subby' | 'zip';
type Slot = 'current' | 'prev' | 'older' | 'new';
const folder = () => new Directory(Paths.document, AUTO_BACKUP_DIR);
const fileOf = (slot: Slot, ext: Ext) => new File(folder(), `${NAME}${slot === 'current' ? '' : `-${slot}`}.${ext}`);
const SLOTS: Slot[] = ['current', 'prev', 'older', 'new'];
const EXTS: Ext[] = ['subby', 'zip'];

const settings = () => useSettingsStore.getState().autoBackup;
const save = (next: AutoBackupSettings | null) => useSettingsStore.getState().set('autoBackup', next);

/** The key automatic backups are encrypted with, or null (none set up, or lost: a restore onto a new phone). */
export const autoBackupKey = (): BackupKey | null => backupKeyFromText(SecureStore.getItem(KEY, KEY_OPTIONS));

/** Encrypted automatic backups, but no key on this phone: they wait for the passphrase (`setUpAutoBackup`). */
export const autoBackupNeedsKey = (s = settings()) => Boolean(s?.on && s.encrypted && !autoBackupKey());

/**
 * A setup in progress: deriving the key from a passphrase takes a while on a phone (scrypt in JS), so onboarding
 * goes on meanwhile and the Backup screen shows how far it is. Null when none is running.
 */
export const useAutoBackupSetup = create<{ progress: number | null }>(() => ({ progress: null }));

/**
 * Turns automatic backups on, with a passphrase (encrypted) or null (plain), and makes the first one. Also how the
 * passphrase changes or goes. The first time on this install, an automatic backup already here (one the phone's
 * backup restored, not restored into the app) is kept aside as `older` rather than replaced by the new ones.
 */
export async function setUpAutoBackup(passphrase: string | null) {
  const before = settings();
  if (passphrase) {
    useAutoBackupSetup.setState({ progress: 0 });
    let shown = 0;
    try {
      const key = await deriveBackupKey(passphrase, (p) => {
        // Whole percents only: scrypt reports far more often than the screen needs.
        if (Math.floor(p * 100) === shown) return;
        shown = Math.floor(p * 100);
        useAutoBackupSetup.setState({ progress: p });
      });
      await SecureStore.setItemAsync(KEY, backupKeyToText(key), KEY_OPTIONS);
    } finally {
      useAutoBackupSetup.setState({ progress: null });
    }
  } else await SecureStore.deleteItemAsync(KEY, KEY_OPTIONS);
  if (!before) await keepFoundBackup();
  await save({
    on: true,
    encrypted: passphrase !== null,
    since: before?.on ? before.since : Date.now(),
    lastAt: before?.lastAt ?? null,
    fingerprint: null,
    photosLeftOut: false,
  });
  await registerAutoBackupTask();
  return runAutoBackup({ force: true });
}

/** Turns them off: the files and the key go too, so the phone's backup doesn't keep restoring an old copy. */
export async function turnOffAutoBackup() {
  const before = settings();
  await save(before ? { ...before, on: false, fingerprint: null } : { on: false, encrypted: false, since: Date.now(), lastAt: null, fingerprint: null, photosLeftOut: false });
  await SecureStore.deleteItemAsync(KEY, KEY_OPTIONS);
  for (const slot of SLOTS) for (const ext of EXTS) removeFile(fileOf(slot, ext));
  await unregisterAutoBackupTask();
}

export type AutoBackupRun = 'off' | 'needsKey' | 'unchanged' | 'tooSoon' | 'done';

/**
 * Backs up if automatic backups are on, something changed since the last one, and the last is at least `minAgeMs`
 * old (`force`: now, whatever changed). One at a time: a second call waits for the first and then decides.
 */
export function runAutoBackup({ force = false, minAgeMs = 0 }: { force?: boolean; minAgeMs?: number } = {}): Promise<AutoBackupRun> {
  const next = running.then(() => backUp(force, minAgeMs));
  running = next.catch(() => {});
  return next;
}
let running: Promise<unknown> = Promise.resolve();

async function backUp(force: boolean, minAgeMs: number): Promise<AutoBackupRun> {
  const s = settings();
  if (!s?.on) return 'off';
  const key = s.encrypted ? autoBackupKey() : null;
  if (s.encrypted && !key) return 'needsKey'; // never quietly plain
  const fingerprint = await currentFingerprint();
  if (!force && fingerprint === s.fingerprint) return 'unchanged';
  if (!force && s.lastAt !== null && Date.now() - s.lastAt < minAgeMs) return 'tooSoon';

  let built = await buildBackup({ encrypt: key });
  const photosLeftOut = built.bytes.length > AUTO_BACKUP_MAX_BYTES && built.photos > 0;
  if (photosLeftOut) built = await buildBackup({ encrypt: key, photos: false });

  const ext: Ext = key ? 'subby' : 'zip';
  const dir = folder();
  dir.create({ idempotent: true, intermediates: true });
  // Written next to the current one first, so a failure halfway never leaves a broken backup in its place.
  const fresh = fileOf('new', ext);
  removeFile(fresh);
  fresh.create();
  fresh.write(built.bytes);
  const current = fileOf('current', ext);
  if (current.exists) {
    removeFile(fileOf('prev', ext));
    await current.move(fileOf('prev', ext));
  }
  await fresh.move(fileOf('current', ext));
  // The other kind (before the passphrase was set or removed) would sit there readable, or never be updated.
  for (const slot of ['current', 'prev', 'new'] as const) removeFile(fileOf(slot, ext === 'subby' ? 'zip' : 'subby'));

  const latest = settings() ?? s;
  await save({ ...latest, lastAt: Date.now(), fingerprint, photosLeftOut });
  return 'done';
}

/** Rows and the newest edit (tombstones bump `updatedAt`): equal means nothing to back up. */
async function currentFingerprint() {
  const part = async (table: typeof schema.childrenTable | typeof schema.logsTable) => {
    const [row] = await db.select({ n: count(), newest: max(table.updatedAt) }).from(table);
    return `${row?.n ?? 0}:${row?.newest ?? 0}`;
  };
  return `${await part(schema.childrenTable)}/${await part(schema.logsTable)}`;
}

export type FoundBackup = { file: File; at: number | null; encrypted: boolean };

/**
 * An automatic backup on this phone: the phone's own backup brought it back to a fresh install (or the app's data
 * was lost). The newest first: current, then the one before, then one kept aside.
 */
/**
 * A restored file's time in ms, or null. Android's restore from Google's backup sets a file's time in seconds where
 * milliseconds belong (seen 2026-12-21: "made on Wed, Jan 21, 1970"), so a time inside 1970 is taken as seconds; one
 * that's still not a plausible backup time (before 2025, or in the future) shows no date.
 */
export function fileTimeMs(t: number | null | undefined, now = Date.now()): number | null {
  if (!t || t <= 0) return null;
  const ms = t < 365 * DAY_MS ? t * 1000 : t;
  return ms >= EARLIEST_BACKUP_MS && ms <= now + DAY_MS ? ms : null;
}

const EARLIEST_BACKUP_MS = Date.UTC(2025, 0, 1);

export function findAutoBackup(): FoundBackup | null {
  for (const slot of ['current', 'prev', 'older'] as const) {
    for (const ext of EXTS) {
      const file = fileOf(slot, ext);
      if (file.exists) return { file, at: fileTimeMs(file.modificationTime), encrypted: ext === 'subby' };
    }
  }
  return null;
}

async function keepFoundBackup() {
  for (const ext of EXTS) {
    const current = fileOf('current', ext);
    if (!current.exists) continue;
    removeFile(fileOf('older', ext));
    await current.move(fileOf('older', ext));
  }
}

function removeFile(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {
    // already gone
  }
}

// --- when ------------------------------------------------------------------------------------------------------

/** Root layout: a backup when leaving the app after changes (hourly at most), and when opening it a day later. */
export function useAutoBackup(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    const quietly = (minAgeMs: number) => void runAutoBackup({ minAgeMs }).catch(() => {});
    quietly(DAILY_MS);
    if (settings()?.on) void registerAutoBackupTask().catch(() => {});
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') quietly(AFTER_CHANGES_MS);
      else if (state === 'active') quietly(DAILY_MS);
    });
    return () => sub.remove();
  }, [ready]);
}

/** The daily background run, while automatic backups are on (the OS decides when; at best once a day). */
export async function registerAutoBackupTask() {
  if (!TaskManager || !BackgroundTask) return;
  if ((await BackgroundTask.getStatusAsync()) !== BackgroundTask.BackgroundTaskStatus.Available) return;
  if (!(await TaskManager.isTaskRegisteredAsync(AUTO_BACKUP_TASK))) await BackgroundTask.registerTaskAsync(AUTO_BACKUP_TASK, { minimumInterval: 24 * 60 });
}

async function unregisterAutoBackupTask() {
  if (!TaskManager || !BackgroundTask) return;
  if (await TaskManager.isTaskRegisteredAsync(AUTO_BACKUP_TASK)) await BackgroundTask.unregisterTaskAsync(AUTO_BACKUP_TASK);
}

/** For diagnostics: whether the daily task is registered. */
export async function autoBackupTaskRegistered() {
  return Boolean(TaskManager && (await TaskManager.isTaskRegisteredAsync(AUTO_BACKUP_TASK)));
}

// --- Google's side (Android) -------------------------------------------------------------------------------------

/**
 * Google backs an app up in its own nightly run (charging, on Wi-Fi, idle), for apps it picks each night, and asks
 * for a 7-day backoff after each one: about weekly (overnight capture, 2026-12-07). This long without one, it looks off.
 */
export const GOOGLE_STALE_MS = 10 * DAY_MS;

export type GoogleBackupHealth =
  | { kind: 'waiting' }
  | { kind: 'ok'; at: number }
  | { kind: 'off'; at: number | null }
  | { kind: 'tooBig'; at: number };

/**
 * From what our backup agent noted (modules/subby-backup), since automatic backups were turned on: Android can't say
 * whether backup is on, so more than a week without Google backing us up is taken to mean it's off.
 */
export function googleBackupHealth(
  status: { lastBackupAt: number | null; quotaExceededAt: number | null },
  since: number,
  now = Date.now(),
): GoogleBackupHealth {
  const { lastBackupAt: last, quotaExceededAt: tooBig } = status;
  if (tooBig !== null && (last === null || last < tooBig)) return { kind: 'tooBig', at: tooBig };
  if (last !== null) return now - last <= GOOGLE_STALE_MS ? { kind: 'ok', at: last } : { kind: 'off', at: last };
  return now - since <= GOOGLE_STALE_MS ? { kind: 'waiting' } : { kind: 'off', at: null };
}
