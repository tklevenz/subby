import { create } from 'zustand';
import { useSettingsStore, type SyncSettings } from '../../store/useSettingsStore';
import { deviceIdentity } from './keystore';
import { SyncSession } from './api';

export type SyncStatus = {
  phase: 'off' | 'idle' | 'syncing' | 'error';
  error: string | null;
  /** Local changes not yet uploaded. */
  pending: number;
  /** During a long first upload or download. */
  progress: { label: string; done: number } | null;
  /** The family's phones, from the verified device log. */
  members: { id: string; isMe: boolean }[];
  /** Phones that joined since this phone last looked (shown once as a heads-up). */
  newDevices: string[];
  /** Another phone removed this one from the family: it can only turn sync off. */
  removed: boolean;
  /** This phone's sync identity is gone (a restored backup, a new phone): it can only turn sync off and join again. */
  identityLost: boolean;
  /** Whether the family has a recovery key (from the verified device log). */
  hasRecovery: boolean;
  /** Local changes too large for the server, left unsynced (a very long note). */
  tooLarge: number;
  /** How far this phone's clock is off the server's (ms, positive: ahead), when it's enough to lose edits. */
  clockOff: number | null;
  /** The last run that failed, kept after later runs succeed (for diagnostics). */
  lastError: { message: string; at: number } | null;
};


/** What the status holds with sync off: also what turning sync off goes back to (except `lastError`, kept for support). */
export const INITIAL_STATUS: SyncStatus = {
  phase: 'off',
  error: null,
  pending: 0,
  progress: null,
  members: [],
  newDevices: [],
  removed: false,
  identityLost: false,
  hasRecovery: false,
  tooLarge: 0,
  clockOff: null,
  lastError: null,
};

export const useSyncStore = create<SyncStatus>(() => INITIAL_STATUS);

let session: SyncSession | null = null;
/** Sync is being turned off: every session handed out is cancelled, until `dropSession`. */
let cancelled = false;
export function sessionFor(s: SyncSettings) {
  if (!session || session.server !== s.server || session.deviceId !== s.deviceId) {
    session = new SyncSession(s.server, s.deviceId, deviceIdentity());
    if (cancelled) session.abort();
  }
  return session;
}
/**
 * Turning sync off: the session's requests give up at once (`SyncCancelled`), and so does every later one, from
 * whatever still holds or asks for the session, until `dropSession`. Leaving the family uses a session of its own.
 */
export const cancelSession = () => {
  cancelled = true;
  session?.abort();
};
/** The next request logs in again (after turning sync off). */
export const dropSession = () => {
  session = null;
  cancelled = false;
};

export const syncSettings = () => useSettingsStore.getState().sync;
/**
 * Merges `patch` into the sync settings. With `familyId` (the family the patch was worked out for), only while the
 * settings are still that family's: a write that arrives after sync was turned off and set up again (or joined)
 * would otherwise land on the new family's settings (an old `lastSeq` or `pulledEpochs`, A20).
 * A patch built from the settings themselves (a name added to `names`) goes in as a function: it gets them as they are
 * now, not as they were before an await, when another run or a pull may have changed them (A22).
 */
export const saveSync = (patch: Partial<SyncSettings> | ((now: SyncSettings) => Partial<SyncSettings>), familyId?: string) => {
  const current = syncSettings();
  if (!current || (familyId !== undefined && current.familyId !== familyId)) return Promise.resolve();
  return useSettingsStore.getState().set('sync', { ...current, ...(typeof patch === 'function' ? patch(current) : patch) });
};

/** The settings of a phone that just began syncing with a family (set up, joined, recovered). */
export const newSyncSettings = (f: { server: string; familyId: string; deviceId: string; knownDevices: string[]; logSeen: NonNullable<SyncSettings['logSeen']> }): SyncSettings => ({
  server: f.server,
  familyId: f.familyId,
  deviceId: f.deviceId,
  lastSeq: 0,
  lastSyncedAt: null,
  since: Date.now(),
  knownDevices: f.knownDevices,
  photosFamily: f.familyId,
  logSeen: f.logSeen,
});
