import { t } from '@subby/shared/i18n';
import { errorMessage } from '../errorMessage';
import * as Device from 'expo-device';
import * as Application from 'expo-application';
import { Platform } from 'react-native';
import { and, count, eq, gt, notInArray } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { uuidv7 } from 'uuidv7';
import type { Child, LogEntry } from '@subby/shared';
import {
  RECOVERY_SIGNER,
  appendEntry,
  assertLogContinues,
  belowFloors,
  pulledEpochs,
  entriesToRestore,
  formerSelves,
  fromBase64,
  installTag,
  newSymmetricKey,
  openFamilyKey,
  verifyDeviceLog,
  withinEpoch,
  type DeviceLogEntry,
  type DeviceLogState,
  type RestoreFloor,
} from '@subby/shared/crypto';
import { MAX_RECORD_DATA, clockOff, clockOffset, compareVersions, pageContinues, pushChunks, serverWentBack, settlePush, sealRecord, type SyncRecord } from '@subby/shared/sync';
import { db, schema } from '../../db/client';
import { markAllPending } from './pending';
import { useChildStore } from '../../store/useChildStore';
import { useLogStore } from '../../store/useLogStore';
import { activeChildOf } from '../../store/useActiveChild';
import { useSettingsStore, type SyncSettings } from '../../store/useSettingsStore';
import { checkServer, createFamily, isHttpError, isRemoved, normalizeServerUrl, sealEpochs, sealTo, SyncCancelled, SyncHttpError, SyncSession } from './api';
import { notifyFamily, notifyRemoved } from '../reminders/family';
import { requestNotifications } from '../reminders/scheduler';
import { IdentityLostError, clearSyncSecrets, deviceIdentity, ensureDeviceIdentity, hasDeviceIdentity, loadFamilyKeys, saveFamilyKeys } from './keystore';
import { blobIdsOf, childToBody, logToBody, sameBody } from './records';
import { downloadPhotos, forgetPhotoUploads, queueUnsyncedPhotos, uploadPhotos, uploadPhotosAsTheyAre } from './photos';
import { canWrite, forgetAccess, refreshEntitlement, restoreQuietly, useAccessStore } from './access';
import { cancelInactivityWarning, planInactivityWarning } from './inactivity';
import { removeDevices } from './family';
import { applyOpened, applyPage, openAll, quietNextRun, takePulledLogs, type DeviceBody } from './apply';
import { closeLive } from './live';
import { backgroundTime } from '../../modules/subby-background-time';
import { INITIAL_STATUS, cancelSession, dropSession, newSyncSettings, saveSync, sessionFor, syncSettings, useSyncStore } from './state';

/** Rows per push request (a batch of large notes is split further by `pushChunks`). */
const PUSH_BATCH = 500;

/** The server's limit on a record's ciphertext (base64url characters). */
const MAX_RECORD_CHARS = Math.ceil((MAX_RECORD_DATA * 4) / 3);


export async function pendingCount(): Promise<number> {
  const [c] = await db.select({ n: count() }).from(schema.childrenTable).where(eq(schema.childrenTable.syncStatus, 'pending'));
  const [l] = await db.select({ n: count() }).from(schema.logsTable).where(eq(schema.logsTable.syncStatus, 'pending'));
  return (c?.n ?? 0) + (l?.n ?? 0);
}

// --- setup / leave ----------------------------------------------------------------------------------------

/**
 * Sync brings messages no reminder switch asks for (removed from the family, the inactivity warning, family
 * alerts once turned on), so permission is asked when sync starts here: set up, joined or recovered. Only asks
 * if the phone still can; the flow doesn't wait for the answer.
 */
export function askForSyncNotifications() {
  void requestNotifications().catch(() => {});
}

/** Creates a new family on the server with this phone as its first device, then uploads everything. */
export async function setUpSync(serverInput: string, deviceName: string) {
  await syncSettled();
  const server = normalizeServerUrl(serverInput);
  await checkServer(server);

  const identity = ensureDeviceIdentity();
  const deviceId = uuidv7();
  const familyId = uuidv7();
  const keys = { sign: identity.sign.publicKey, box: identity.box.publicKey };
  const familyKey = newSymmetricKey();
  // The create entry commits to the first family key, so every phone can check the key it's given.
  const entry = appendEntry(null, 0, { id: deviceId, keys: identity }, { type: 'create', deviceId, keys, familyKey: { epoch: 1, key: familyKey } }, Date.now());
  await createFamily(server, { familyId, entry, sealedKey: sealTo(identity.box.publicKey, familyKey) });

  saveFamilyKeys(new Map([[1, familyKey]]));
  // Everything on this phone goes up, including deletions made before sync existed, and photos to this family.
  await markAllPending();
  await forgetPhotoUploads();
  await useSettingsStore
    .getState()
    .set('sync', newSyncSettings({ server, familyId, deviceId, knownDevices: [deviceId], logSeen: { length: 1, head: verifyDeviceLog([entry]).head } }));
  await pushDeviceName(deviceName);
  requestSync(0);
  askForSyncNotifications();
}

/** Turning sync off, while it's going: no run starts, and setup and joining wait for it (`syncSettled`). */
let stopping: Promise<void> | null = null;

/**
 * Stops syncing on this phone. Local data stays; this phone's keys are forgotten. A run going on is cancelled and
 * waited for first: it holds the settings it started with, and its writes, alerts and inactivity warning must not
 * land after sync is off, or on a family this phone sets up or joins next (A20).
 */
export function turnOffSync(): Promise<void> {
  stopping ??= (async () => {
    try {
      const settings = syncSettings();
      // A sync asked for just before doesn't run after, and live notifications stop asking.
      if (timer) clearTimeout(timer);
      timer = null;
      closeLive();
      cancelSession();
      await running?.catch(() => {});
      // Leave the family properly when the server is reachable; offline, the other phones can remove this one.
      // The last phone leaving deletes the family on the server.
      if (settings) await leaveFamily(settings).catch(() => {});
      await forgetSync();
    } finally {
      stopping = null;
    }
  })();
  return stopping;
}

/** Resolves once no run is going and sync isn't being turned off: before setting up or joining a family. */
export async function syncSettled() {
  await stopping;
  await running?.catch(() => {});
}

async function forgetSync() {
  closeLive();
  forgetAccess();
  dropSession();
  failures = 0;
  takePulledLogs(); // entries of the family just left: no alerts for them on the next one
  await cancelInactivityWarning();
  await useSettingsStore.getState().set('sync', null);
  await clearSyncSecrets();
  // The last error stays for support (diagnostics); everything else goes back to what an unset-up phone has.
  useSyncStore.setState({ ...INITIAL_STATUS, lastError: useSyncStore.getState().lastError });
}

async function leaveFamily(settings: SyncSettings) {
  // Not `sessionFor`: that one is cancelled by now.
  const api = new SyncSession(settings.server, settings.deviceId, deviceIdentity());
  const { entries, state } = await refreshMembers(api, settings);
  const me = { id: settings.deviceId, keys: deviceIdentity() };
  const entry = appendEntry(state, entries.length, me, { type: 'remove', deviceId: settings.deviceId }, Date.now());
  await api.appendLog(entry);
}

// --- one sync run -----------------------------------------------------------------------------------------

let running: Promise<void> | null = null;
let again = false; // a request that came in during a run: one more run after it
/** Failed runs in a row, and how long to wait before the next try after each. */
let failures = 0;
const RETRY_MS = [5_000, 15_000, 60_000, 5 * 60_000];

/** Runs a sync now, or once more right after the current one finishes. Nothing while sync is being turned off. */
export function syncNow(): Promise<void> {
  if (stopping) return Promise.resolve();
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      // `again` (a request during the run) and the run's own answer (it followed a move, or the server was restored).
      for (let repeat = true; repeat && !stopping; ) {
        again = false;
        repeat = (await runOnce()) || again;
      }
      failures = 0;
    } catch (e) {
      // No connection, or the server is busy or down for a moment: try again soon, not only on the next write,
      // foreground or background run (at best 15 minutes away). Other errors need something to change first.
      if (isHttpError(e) && (e.status === 0 || e.status === 429 || e.status >= 500)) {
        requestSync(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
      } else if (again) {
        // Asked for during the run that failed (a new entry, a live notice): that request still gets its run.
        requestSync(0);
      }
      throw e;
    } finally {
      running = null;
    }
  })();
  return running;
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** When the waiting run (`timer`) starts. */
let timerDue = 0;
/**
 * A run in `delayMs`, for local writes, app foreground, live notices and retries. One waits at a time, the earliest
 * asked for: a later request (a retry 5 min after a failure) never pushes back one already waiting (a new entry's).
 * Writes in a row join the first one's run, or the next after it (`syncNow` runs again for requests during a run).
 */
export function requestSync(delayMs = 1500) {
  if (!syncSettings() || stopping) return;
  const due = Date.now() + delayMs;
  if (timer && timerDue <= due) return;
  if (timer) clearTimeout(timer);
  timerDue = due;
  timer = setTimeout(() => {
    timer = null;
    syncNow().catch(() => {});
  }, delayMs);
}

/** How long the system is asked to keep this phone online after it leaves the screen (iOS gives ~30 s anyway). */
const HOLD_SECONDS = 30;
/** Calls of `syncBeforeSuspend` still going: the hold ends with the last. */
let holds = 0;

/**
 * The app is leaving the foreground. Changes not sent yet go now, with background time held until the run is done:
 * Android 15+ cuts a backgrounded app off the network 5 s after it leaves the screen (seen on the Pixels; a run
 * started as the screen locked never reached the server, A16), and iOS suspends it within seconds. A requested run
 * starts at once instead of after its delay: Android stops JS timers while the app is paused, which also holds back
 * the retry after a failure, so a failed run (cut off before the hold began) is tried once more right away.
 */
export async function syncBeforeSuspend() {
  if (!syncSettings() || stopping) return;
  const requested = !!timer;
  if (timer) clearTimeout(timer);
  timer = null;
  // Nothing to send: the pull can wait for a push, the next foreground or a background run.
  if (!requested && !running && !(canWrite() && (await pendingCount()) > 0)) return;
  if (holds++ === 0) backgroundTime?.begin(HOLD_SECONDS);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      // A requested run asks for one even during a run: that one may be past its push already (an entry logged
      // a moment after the app opened, then the screen locked). Otherwise the run going on is enough.
      const run = attempt === 0 && requested ? syncNow() : (running ?? syncNow());
      if (await run.then(() => true, () => false)) break;
      // The failure armed a retry by timer; this try replaces it.
      if (timer) clearTimeout(timer);
      timer = null;
    }
  } finally {
    if (--holds === 0) backgroundTime?.end();
  }
}

/** One run. Returns whether another should follow right away (it restarted after a restore). */
async function runOnce(): Promise<boolean> {
  const settings = syncSettings();
  if (!settings) {
    useSyncStore.setState({ phase: 'off' });
    return false;
  }
  useSyncStore.setState({ phase: 'syncing', error: null });
  try {
    if (!hasDeviceIdentity()) throw new IdentityLostError();
    const api = sessionFor(settings);
    let { entries, state } = await refreshMembers(api, settings);
    let keys = await refreshKeys(api, state);
    // Finish what a phone left half done (a grant or a rotation), then work with the result.
    let restarted = false;
    const healed = await heal(api, settings, entries, state, keys);
    if (healed.changed) {
      restarted = healed.again;
      ({ entries, state } = await refreshMembers(api, settings));
      keys = await refreshKeys(api, state);
    }
    // A phone moved to another family before photo references were tracked: re-upload its own photos once.
    // Only then: run every time, it would re-queue a photo that stays on this phone (too large, or no room on the
    // server) with a new version on every run, pushing it forever and overwriting other phones' edits.
    if (settings.photosFamily !== settings.familyId) {
      await forgetPhotoUploads({ onlyLocal: true });
      await queueUnsyncedPhotos();
      await saveSync({ photosFamily: settings.familyId }, settings.familyId);
    }
    // A device over the family's limit (hosted, after the trial) still pulls; its own changes wait, pending, until there's room.
    await refreshEntitlement(api);
    // Just joined with its own data: take what the family already has before pushing the rest (see `merging`).
    let merged = false;
    if (settings.merging) {
      const first = await pullAll(api, settings, keys, syncSettings()?.lastSeq ?? settings.lastSeq);
      merged = first.applied;
      restarted ||= first.again;
      await forgetPhotoUploads({ onlyPending: true });
      await saveSync({ merging: undefined }, settings.familyId);
    }
    const pushed = canWrite() ? await pushUnlessLocked(api, settings, keys) : { applied: false, tooLarge: 0 };
    const pulled = await pullAll(api, settings, keys, syncSettings()?.lastSeq ?? settings.lastSeq);
    const applied = pulled.applied || pushed.applied || merged;
    restarted ||= pulled.again;
    const photos = await downloadPhotos(api, (done) => useSyncStore.setState({ progress: { label: t('sync.progress.photos'), done } }));
    // Phones set up before names (or tags) existed, whose name record was lost, or last written by another phone
    // (a move): publish their own once.
    const own = syncSettings();
    const tag = thisInstallTag();
    if (
      canWrite() &&
      (!own?.names?.[settings.deviceId] || own.nameVersions?.[settings.deviceId]?.deviceId !== settings.deviceId || (tag && own.tags?.[settings.deviceId] !== tag))
    ) {
      await pushDeviceName(own?.names?.[settings.deviceId] ?? defaultDeviceName());
    }
    // After the names: an earlier entry of this phone in the family goes.
    restarted = (await removeFormerSelves(api, state, settings.deviceId).catch((e) => void console.warn('[sync] removing an earlier entry failed', e))) || restarted;
    // Being turned off (the failure above may have been that): no alerts or warning for the family it's leaving.
    if (stopping) throw new SyncCancelled();
    await saveSync({ lastSyncedAt: Date.now() }, settings.familyId);
    if (applied || photos) await reloadStores();
    await notifyFamily(takePulledLogs()).catch((e) => console.warn('Family notifications failed', e)); // i18n-ignore
    await planInactivityWarning(useAccessStore.getState().entitlement?.inactiveDays).catch((e) => console.warn('Planning the inactivity warning failed', e)); // i18n-ignore
    useSyncStore.setState({ phase: 'idle', error: null, removed: false, identityLost: false, progress: null, pending: await pendingCount(), tooLarge: pushed.tooLarge });
    return restarted;
  } catch (e) {
    // Sync is being turned off (its session was cancelled), or already was: this run's failure isn't news.
    if (e instanceof SyncCancelled || !syncSettings()) {
      useSyncStore.setState({ ...INITIAL_STATUS, lastError: useSyncStore.getState().lastError });
      return false;
    }
    const identityLost = e instanceof IdentityLostError;
    const removed = !identityLost && isRemoved(e);
    const message = removed ? t('sync.error.removed') : errorMessage(e);
    useSyncStore.setState({ phase: 'error', error: message, lastError: { message, at: Date.now() }, removed, identityLost, progress: null, pending: await pendingCount() });
    if (removed && !syncSettings()?.removedNotified) {
      await notifyRemoved().catch((n) => console.warn('Removed notification failed', n)); // i18n-ignore
      await saveSync({ removedNotified: true }, settings.familyId);
    }
    throw e;
  }
}

/** Pushes; a 402 (the trial or grace just ended) only means this device's changes wait for room. */
async function pushUnlessLocked(api: SyncSession, settings: SyncSettings, keys: Keys) {
  try {
    return await pushAll(api, settings, keys);
  } catch (e) {
    if (!isHttpError(e, 402)) throw e;
    await refreshEntitlement(api);
    return { applied: false, tooLarge: 0 };
  }
}

export { isRemoved };

/**
 * Verifies the signed device log (a server can't add phones on its own, nor serve an older log than this phone
 * saw) and publishes the members. Phones that weren't there last time are flagged once, so a parent notices a
 * phone they didn't add.
 */
export async function refreshMembers(api: SyncSession, settings: SyncSettings) {
  let { entries } = await api.log();
  // The server lost entries this phone verified (it was restored from a backup): give them back as they were
  // signed. The server checks they continue its log; anything else still fails below.
  const lost = entriesToRestore(entries, syncSettings()?.log);
  if (lost) {
    console.warn(`[sync] the server lost ${lost.length} phone list entries; giving them back`);
    await api.restoreLog(lost);
    ({ entries } = await api.log());
  }
  // Read after the last await: another call (a rename's key refresh) may have seen, and saved, a longer log meanwhile,
  // and checking against an older copy would let this one save a shorter log over it.
  const saved = syncSettings();
  assertLogContinues(entries, saved?.logSeen ?? settings.logSeen);
  const state = verifyDeviceLog(entries);
  if (saved?.logSeen?.length !== entries.length || saved?.log?.length !== entries.length) {
    await saveSync({ logSeen: { length: entries.length, head: state.head }, log: entries }, settings.familyId);
  }
  if (!state.members.has(settings.deviceId)) throw new SyncHttpError(401, 'Removed'); // i18n-ignore
  const ids = [...state.members.keys()];
  // As known now, not when the run started: a run looks twice when it healed something, and would flag a phone twice.
  const known = new Set((syncSettings() ?? settings).knownDevices ?? [settings.deviceId]);
  const unknown = ids.filter((id) => !known.has(id));
  // A phone this one added isn't news, even when a run sees it before `approveClaim` has saved it.
  const own = new Set(entries.filter((e) => e.type === 'add' && e.signer === settings.deviceId).map((e) => e.deviceId));
  const added = unknown.filter((id) => !own.has(id));
  if (unknown.length || ids.length !== known.size) await saveSync({ knownDevices: ids }, settings.familyId);
  useSyncStore.setState((s) => ({
    members: ids.map((id) => ({ id, isMe: id === settings.deviceId })),
    hasRecovery: state.recovery !== null,
    newDevices: added.length ? [...s.newDevices, ...added] : s.newDevices,
  }));
  return { entries, state };
}

/**
 * Opens any family keys sealed to this device that it doesn't have yet (new epochs after a removal), each checked
 * against its commitment in the verified device log. The current epoch is the log's, never the server's word.
 */
export async function refreshKeys(api: SyncSession, state?: DeviceLogState) {
  const log = state ?? (await refreshMembers(api, syncSettings()!)).state;
  const res = await api.keys();
  // Read after the await: a rotation saved meanwhile would be overwritten.
  const keys = loadFamilyKeys();
  let changed = false;
  let identity: ReturnType<typeof deviceIdentity> | undefined;
  for (const k of res.keys) {
    if (keys.has(k.epoch)) continue;
    identity ??= deviceIdentity();
    keys.set(k.epoch, openFamilyKey(identity, log, k.epoch, fromBase64(k.sealed)));
    changed = true;
  }
  if (changed) saveFamilyKeys(keys);
  if (!keys.has(log.epoch)) throw new Error(t('sync.error.noKey'));
  return { keys, epoch: log.epoch, missing: res.missing ?? [], closedAt: log.closedAt };
}

type Keys = Awaited<ReturnType<typeof refreshKeys>>;

/**
 * Finishes what another phone (or this one) left half done: grants epochs a member lacks, sealed only to keys from
 * the verified log, and starts the epoch the log says is owed (after a removal or a replaced recovery key).
 * Returns whether it changed anything, and whether the run should start over (`again`). A rotation another phone made first is fine.
 */
async function heal(api: SyncSession, settings: SyncSettings, entries: DeviceLogEntry[], state: DeviceLogState, { keys, missing }: Keys) {
  let changed = false;
  let again = false;
  for (const { recipient, epochs } of missing) {
    const member = recipient === RECOVERY_SIGNER ? state.recovery : state.members.get(recipient);
    const held = epochs.filter((e) => keys.has(e));
    if (!member || !held.length) continue;
    await api.grant(recipient, sealEpochs(member.boxKey, held.map((epoch): [number, Uint8Array] => [epoch, keys.get(epoch)!])));
    changed = true;
  }
  if (state.rotationDue) {
    try {
      again = (await rotateKeys(api, settings, entries, state, keys)).again;
    } catch (e) {
      // Another phone rotated at the same moment: its epoch counts.
      if (!isHttpError(e, 400, 409)) throw e;
    }
    changed = true;
  }
  return { changed, again };
}

/**
 * Starts the next epoch: its signed log entry commits to a new key, sealed to every member and the recovery key,
 * stored by the server in one step. Whoever had the old key (a removed phone, old recovery words) can't read on.
 * The entry also closes the old epochs at the seq this phone has pulled to (`closedSeq`), so nothing written with
 * an old key later counts. The server takes it only at the family's latest seq: pull first, again if another
 * phone pushed in between.
 */
export async function rotateKeys(api: SyncSession, settings: SyncSettings, entries: DeviceLogEntry[], state: DeviceLogState, keys: Map<number, Uint8Array>) {
  const me = { id: settings.deviceId, keys: deviceIdentity() };
  const epoch = state.epoch + 1;
  const key = newSymmetricKey();
  const sealed: Record<string, string> = {};
  for (const [id, m] of state.members) sealed[id] = sealTo(m.boxKey, key);
  if (state.recovery) sealed[RECOVERY_SIGNER] = sealTo(state.recovery.boxKey, key);
  const current: Keys = { keys, epoch: state.epoch, missing: [], closedAt: state.closedAt };
  let again = false;
  for (let attempt = 1; ; attempt++) {
    const pulled = await pullAll(api, settings, current, syncSettings()?.lastSeq ?? 0);
    again ||= pulled.again;
    if (pulled.applied) await reloadStores();
    const closedSeq = syncSettings()?.lastSeq ?? 0;
    const entry = appendEntry(state, entries.length, me, { type: 'epoch', deviceId: me.id, familyKey: { epoch, key }, closedSeq }, Date.now());
    try {
      await api.rotate(entry, sealed);
      break;
    } catch (e) {
      if (!isHttpError(e, 409) || attempt === 3) throw e;
    }
  }
  keys.set(epoch, key);
  // Added to what's stored now: `keys` is from before the pulls.
  saveFamilyKeys(loadFamilyKeys().set(epoch, key));
  return { epoch, key, again };
}

async function pushAll(api: SyncSession, settings: SyncSettings, { keys, epoch, closedAt }: Keys) {
  const key = keys.get(epoch)!;
  const meta = (id: string, kind: 'child' | 'log', row: Child | LogEntry) => ({
    id,
    kind,
    updatedAt: row.updatedAt,
    deviceId: settings.deviceId,
    deleted: row.isDeleted,
    // Lets the server delete photos no version uses any more.
    blobs: row.isDeleted ? [] : blobIdsOf(row),
  });
  let applied = false;
  let done = 0;
  // Rows too large for the server (a huge note): left pending and skipped, so they can't block everything else.
  const tooLarge = new Set<string>();
  // Rows the server called stale without sending a version that beats them: left pending for the next run.
  const held = new Set<string>();
  const unlessSkipped = <T extends { id: SQLiteColumn }>(t: T) => {
    const skip = [...tooLarge, ...held];
    return skip.length ? [notInArray(t.id, skip)] : [];
  };
  if (await redateFutureEdits()) applied = true;

  for (;;) {
    // Children first, so a fresh device sees a child before its entries.
    const c = schema.childrenTable;
    const l = schema.logsTable;
    const children = await db.select().from(c).where(and(eq(c.syncStatus, 'pending'), ...unlessSkipped(c))).limit(PUSH_BATCH);
    const logs = children.length < PUSH_BATCH
      ? await db.select().from(l).where(and(eq(l.syncStatus, 'pending'), ...unlessSkipped(l))).limit(PUSH_BATCH - children.length)
      : [];
    if (!children.length && !logs.length) return { applied, tooLarge: tooLarge.size };

    // The rows now carry photo references the loaded stores don't have yet: reload them afterwards.
    const photos = await uploadPhotos(api, children, logs);
    if (photos.changed) applied = true;
    // Rows whose photo the server was too busy to take: pending for the next run, so they go up with it.
    for (const id of photos.busy) held.add(id);
    const sealed: SyncRecord[] = [
      ...children.filter((row) => !held.has(row.id)).map((row) => sealRecord(key, epoch, meta(row.id, 'child', row), childToBody(row))),
      ...logs.filter((row) => !held.has(row.id)).map((row) => sealRecord(key, epoch, meta(row.id, 'log', row), logToBody(row))),
    ];
    const records = sealed.filter((r) => {
      if ((r.data?.length ?? 0) <= MAX_RECORD_CHARS) return true;
      console.warn(`[sync] ${r.kind} ${r.id} is too large to sync`);
      tooLarge.add(r.id);
      return false;
    });
    if (!records.length) continue;
    const version = new Map([...children, ...logs].map((r) => [r.id, r.updatedAt]));
    const sent = new Map<string, { kind: 'child' | 'log'; deleted: boolean; body: unknown }>([
      ...children.map((r) => [r.id, { kind: 'child' as const, deleted: r.isDeleted, body: childToBody(r) }] as const),
      ...logs.map((r) => [r.id, { kind: 'log' as const, deleted: r.isDeleted, body: logToBody(r) }] as const),
    ]);
    // The server takes at most MAX_REQUEST_BYTES per request: a batch of large notes goes up in several.
    for (const chunk of pushChunks(records)) {
      const res = await api.push(chunk);

      // The winning versions the server sent back for stale ones, of any epoch we hold, unless the log closed that
      // epoch before them. A stale row is settled only if one of them beats it; it's replaced below. Otherwise
      // (an older epoch's version this phone pulled long ago, or a server that withholds it) it stays pending.
      // Only versions that actually open and are well-formed count: the metadata alone is the server's word.
      // An old epoch's version at a seq this phone already pulled isn't news: it would have it (SEC-01).
      const pulledTo = syncSettings()?.lastSeq ?? settings.lastSeq;
      const candidates = (res.newer ?? []).filter(
        (r) => keys.has(r.epoch) && genuineAt(closedAt, r.epoch, r.seq) && (r.epoch === epoch || r.seq > pulledTo),
      );
      const openedNewer = openAll(candidates, keys);
      const genuine = new Set<SyncRecord>(openedNewer.map((o) => o.record));
      const { settled, newer } = settlePush(chunk, res, (r) => genuine.has(r));
      // After a restore every row goes up again, and the server answers with the copy it still has, sealed with an
      // older key this phone pulled to its end (so not news, and not applied). If that copy says word for word what
      // the row says, the row is on the server: settled (A24). It must be one every phone would take (`withinEpoch`,
      // below the restore floors), or it would be on the server for nobody. Only for a row in this push, and a copy
      // at its version or newer: an older copy saying the same isn't this edit (one undone after it was synced).
      const answered = new Set([...settled, ...candidates.map((r) => r.id)]);
      const pushed = new Map(chunk.map((r) => [r.id, r]));
      const stale = new Set(res.stale.filter((id) => pushed.has(id)));
      const copies = (res.newer ?? []).filter(
        (r) =>
          stale.has(r.id) &&
          !answered.has(r.id) &&
          compareVersions(r, pushed.get(r.id)!) >= 0 &&
          keys.has(r.epoch) &&
          withinEpoch({ closedAt }, r.epoch, r.seq) &&
          belowFloors(syncSettings()?.floors, r.epoch, r.seq),
      );
      for (const { record: r, body } of openAll(copies, keys)) {
        const mine = sent.get(r.id);
        if (!mine || mine.kind !== r.kind || mine.deleted !== r.deleted || answered.has(r.id)) continue;
        if (r.deleted || sameBody(r.kind, mine.body, body)) {
          settled.push(r.id);
          answered.add(r.id);
        }
      }
      // Pushed ids the server answered neither way are held too: each pass must leave the query smaller, or a
      // server could keep a phone pushing the same batch forever.
      const settledIds = new Set(settled);
      for (const r of chunk) if (!settledIds.has(r.id)) held.add(r.id);
      // A row beaten by a newer version is settled by applying that version (written as synced, in the same
      // transaction), not here: marked synced first, a crash in between would leave the beaten row looking synced.
      const replaced = new Set(newer.map((r) => r.id));
      db.transaction((tx) => {
        for (const id of settled) {
          if (replaced.has(id)) continue;
          // Only if unchanged since it was read; an edit made meanwhile stays pending for the next round.
          const at = version.get(id)!;
          const table = sent.get(id)!.kind === 'child' ? schema.childrenTable : schema.logsTable;
          tx.update(table).set({ syncStatus: 'synced' }).where(and(eq(table.id, id), eq(table.updatedAt, at))).run();
        }
      });
      if (newer.length) applied = (await applyOpened(openedNewer.filter((o) => (newer as SyncRecord[]).includes(o.record)), settings.deviceId)) || applied;
      done += chunk.length;
      useSyncStore.setState({ progress: { label: t('sync.progress.uploading'), done } });
    }
  }
}

/**
 * Edits made while this phone's clock ran ahead, now that it's right again: dated now, so the server takes them
 * (it refuses ones dated far ahead) and they don't win over every later edit. Returns whether any were.
 */
async function redateFutureEdits() {
  const now = Date.now();
  let changed = false;
  for (const table of [schema.childrenTable, schema.logsTable]) {
    const res = await db.update(table).set({ updatedAt: now }).where(and(eq(table.syncStatus, 'pending'), gt(table.updatedAt, now)));
    if (res.changes) changed = true;
  }
  return changed;
}

/**
 * Pulls every page since `since` and applies it. Returns whether anything changed locally. Records that can't be
 * genuine are skipped: a seq outside the page asked for, or one of an old epoch past the seq the log closed it at
 * (written with a key a removed phone still has, and stored by a server that shouldn't have).
 */
async function pullAll(api: SyncSession, settings: SyncSettings, { keys, epoch, closedAt }: Keys, since: number): Promise<{ applied: boolean; again: boolean }> {
  let seq = since;
  let applied = false;
  let again = false;
  let done = 0;
  // Already past an old epoch's end (a rotation since the last pull closed it there): noted before anything this
  // server answers can start pulling over.
  const pulledBefore = pulledEpochs({ closedAt }, since, syncSettings()?.pulledEpochs);
  if (pulledBefore > (syncSettings()?.pulledEpochs ?? 0)) await saveSync({ pulledEpochs: pulledBefore }, settings.familyId);
  for (let first = true; ; first = false) {
    const sentAt = Date.now();
    const page = await api.pull(seq);
    // The newest edit wins by phone clocks: a clock that's off loses this phone's edits, or others'. Say so.
    if (first) useSyncStore.setState({ clockOff: clockOff(clockOffset(sentAt, Date.now(), page.time)) });
    const gen = page.restored?.gen ?? 0;
    const seenGen = syncSettings()?.restoreGen ?? 0;
    // Restored from a backup (or behind this phone without saying so): the server gets back what it lost, and
    // pulling starts over. A pull from 0 (a new phone, or right after this) just notes the count. The count only goes
    // up, and a restore's seq is at most the server's: a server can't move the floor past what it holds.
    const restored = gen > seenGen;
    if (seq > 0 && (restored || serverWentBack(seq, page))) {
      // Each one uploads every photo again: a server claiming restores over and over gets one per RESYNC_COOLDOWN_MS.
      if (Date.now() - (syncSettings()?.resyncedAt ?? 0) < RESYNC_COOLDOWN_MS) throw new Error(t('sync.error.restoredAgain'));
      await resyncAfterRestore(api, settings.familyId, { epoch, seq: restored ? Math.min(page.restored?.seq ?? 0, page.seq) : page.seq }, Math.max(gen, seenGen));
      seq = 0;
      applied = true;
      again = true;
      continue;
    }
    if (restored) await saveSync({ restoreGen: gen }, settings.familyId);
    if (!pageContinues(seq, page)) throw new Error(t('sync.error.pageStalled', { seq: String(seq) }));
    const genuine = page.records.filter((r) => {
      if (r.seq > seq && r.seq <= page.seq && genuineAt(closedAt, r.epoch, r.seq)) return true; // i18n-ignore
      console.warn(`[sync] refused ${r.kind} record ${r.id}: seq ${r.seq} isn't valid for epoch ${r.epoch}`);
      return false;
    });
    if (page.records.length) {
      applied = (await applyPage(genuine, keys, settings.deviceId)) || applied;
      done += page.records.length;
      if (since === 0 || page.more) useSyncStore.setState({ progress: { label: t('sync.progress.downloading'), done } });
    }
    seq = page.seq;
    const pulled = pulledEpochs({ closedAt }, seq, syncSettings()?.pulledEpochs);
    await saveSync({ lastSeq: seq, ...(pulled > (syncSettings()?.pulledEpochs ?? 0) ? { pulledEpochs: pulled } : {}) }, settings.familyId);
    if (!page.more) return { applied, again };
  }
}

/**
 * A record of `epoch` at `seq` can be genuine: within what the log let that epoch have, below every restore's floor,
 * and not of an old epoch this phone already pulled to its end (`pulledEpochs`: it has every genuine one).
 */
const genuineAt = (closedAt: DeviceLogState['closedAt'], epoch: number, seq: number) =>
  withinEpoch({ closedAt }, epoch, seq) && belowFloors(syncSettings()?.floors, epoch, seq) && epoch > (syncSettings()?.pulledEpochs ?? 0);

/** At most one resync after a restore per this long (a real restore is rare; each costs every photo again). */
const RESYNC_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * The server was restored from a backup (or lost data without saying so): it gets back from this phone what it
 * lost. Every photo goes up again under its id and key (ones it still has are skipped), then every row is marked
 * pending for the next run to push, and this phone's name with it; pulling starts over from 0. Old-key records
 * past the restore's seq were written after the backup by a phone the log had already removed (`floor`).
 * Each step is safe to repeat: until the new count is saved, the next run starts here again.
 */
async function resyncAfterRestore(api: SyncSession, familyId: string, floor: RestoreFloor, gen: number) {
  console.warn(`[sync] the server was restored from a backup (count ${gen}, seq ${floor.seq}); syncing everything again`);
  useSyncStore.setState({ progress: { label: t('sync.progress.restoring'), done: 0 } });
  await uploadPhotosAsTheyAre(api, (done) => useSyncStore.setState({ progress: { label: t('sync.progress.restoring'), done } }), true);
  await markAllPending();
  const settings = syncSettings();
  if (settings?.familyId !== familyId) return; // turned off meanwhile
  const name = settings.names?.[settings.deviceId];
  if (name && canWrite()) await pushDeviceName(name);
  quietNextRun();
  await saveSync((now) => ({ lastSeq: 0, restoreGen: gen, floors: [...(now.floors ?? []), floor], resyncedAt: Date.now() }), familyId);
}
let ownTag: string | null | undefined;
/** This phone's `installTag` (Android), or null (iOS: `formerSelves` goes by the signing key there; Expo Go). */
function thisInstallTag(): string | null {
  if (ownTag === undefined) {
    try {
      ownTag = Platform.OS === 'android' ? installTag(Application.getAndroidId()) : null;
    } catch {
      ownTag = null;
    }
  }
  return ownTag;
}

/**
 * This device's entry from before a reset or reinstall (`formerSelves`) can never sync again: remove it, so it
 * doesn't take a place within the family's device limit or sit in the list. Then the store account's purchase
 * follows quietly, if this family doesn't have it yet.
 */
async function removeFormerSelves(api: SyncSession, state: DeviceLogState, deviceId: string): Promise<boolean> {
  const former = formerSelves(state, deviceId, thisInstallTag(), syncSettings()?.tags ?? {});
  if (!former.length) return false;
  await removeDevices(former);
  void restoreQuietly(api).then((outcome) => outcome === 'restored' && requestSync(0));
  return true;
}

/** A sensible default name for this phone in the family's list, e.g. "Pixel 10". */
export const defaultDeviceName = () => Device.modelName ?? Device.deviceName ?? t('sync.phone');

/** Publishes a phone's name to the family (this phone's at setup, join and rename). */
export async function pushDeviceName(name: string, deviceId?: string) {
  const settings = syncSettings();
  if (!settings) return;
  const api = sessionFor(settings);
  const { keys, epoch } = await refreshKeys(api);
  const id = deviceId ?? settings.deviceId;
  const tag = id === settings.deviceId ? thisInstallTag() : null;
  const meta = { id, kind: 'device' as const, updatedAt: Date.now(), deviceId: settings.deviceId, deleted: false };
  await api.push([sealRecord(keys.get(epoch)!, epoch, meta, { name, ...(tag ? { tag } : {}) } satisfies DeviceBody)]);
  await saveSync((now) => ({
    names: { ...now.names, [id]: name },
    nameVersions: { ...now.nameVersions, [id]: { updatedAt: meta.updatedAt, deviceId: meta.deviceId } },
    ...(tag ? { tags: { ...now.tags, [id]: tag } } : {}),
  }), settings.familyId);
}

async function reloadStores() {
  await useChildStore.getState().hydrate();
  const settings = useSettingsStore.getState();
  const children = useChildStore.getState().children;
  // The active child may have been deleted on another phone, or this phone had none yet.
  const active = activeChildOf(children, settings.activeChildId);
  if (active && active.id !== settings.activeChildId) await settings.set('activeChildId', active.id);
  if (active) await useLogStore.getState().loadLogs(active.id);
  else noChildLeft();
}

/** The last child was deleted (on another phone, or by a restore): forget it here too; onboarding shows. */
export function noChildLeft() {
  useLogStore.getState().unload();
  void useSettingsStore.getState().set('activeChildId', null);
}

