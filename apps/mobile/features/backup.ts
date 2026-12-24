import { t } from '@subby/shared/i18n';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { eq, inArray } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { notePhoto, type Child, type LogEntry } from '@subby/shared';
import {
  decryptBackup,
  encryptBackup,
  encryptBackupWithKey,
  isEncryptedBackup,
  makeBackup,
  planRestore,
  readBackup,
  type BackupContents,
  type BackupKey,
  type RestorePlan,
} from '@subby/shared/domain/backup';
import { db, schema } from '../db/client';
import { deletePhoto, readPhotoBytes, savePhotoBytes } from './photos';
import { childTombstone } from './sync/records';
import { deletedLog } from '../db/tombstone';
import { noChildLeft, requestSync } from './sync/engine';
import { useChildStore } from '../store/useChildStore';
import { useLogStore } from '../store/useLogStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { toIsoDate } from '../store/timeHelpers';
import { downloads, pickedFileName } from '../modules/subby-downloads';

/** Android saves straight into Downloads; elsewhere (iOS) the share sheet has "Save to Files". */
export const savesToDownloads = downloads !== null;

/**
 * Writes a backup of everything on this phone into Downloads (Android), or opens the share sheet with it.
 * Without a passphrase it's a plain zip. Returns the saved file's name in Downloads, if it went there.
 */
export async function saveBackup(passphrase: string | null, onProgress?: (p: number) => void) {
  const { bytes, ...counts } = await buildBackup({ encrypt: passphrase, onProgress });
  const name = `subby-backup-${toIsoDate(Date.now())}.${passphrase ? 'subby' : 'zip'}`;
  const mimeType = passphrase ? 'application/octet-stream' : 'application/zip';
  const file = new File(Paths.cache, name);
  try {
    if (file.exists) file.delete();
    file.create();
    file.write(bytes);
    if (downloads) return { ...counts, savedAs: await downloads.saveToDownloads(file.uri, name, mimeType) };
    await Sharing.shareAsync(file.uri, { mimeType, UTI: passphrase ? 'public.data' : 'public.zip-archive', dialogTitle: t('backup.dialog') });
    return { ...counts, savedAs: null };
  } finally {
    // The share target has its own copy by now; don't leave the data in the cache.
    try {
      if (file.exists) file.delete();
    } catch {}
  }
}

/**
 * Everything on this phone as a backup file's bytes: plain, or encrypted with a passphrase (scrypt each time) or a
 * key derived from one before (automatic backups). Without `photos`, the photo references stay but not the files.
 */
export async function buildBackup({
  encrypt,
  photos: withPhotos = true,
  onProgress,
}: {
  encrypt: string | BackupKey | null;
  photos?: boolean;
  onProgress?: (p: number) => void;
}) {
  const children = await db.select().from(schema.childrenTable);
  const logs = await db.select().from(schema.logsTable);
  const photos = new Map<string, Uint8Array>();
  for (const uri of withPhotos ? [...children.map((c) => c.photoUri), ...logs.map((l) => notePhoto(l.payload))] : []) {
    if (!uri || photos.has(uri)) continue;
    const data = await readPhotoBytes(uri).catch(() => null);
    if (data) photos.set(uri, data);
  }

  const zip = makeBackup({ children, logs, photos, createdAt: Date.now() });
  return {
    bytes: encrypt === null ? zip : typeof encrypt === 'string' ? await encryptBackup(zip, encrypt, onProgress) : encryptBackupWithKey(zip, encrypt),
    children: children.filter((c) => !c.isDeleted).length,
    logs: logs.filter((l) => !l.isDeleted).length,
    photos: photos.size,
  };
}

/** A picked backup file: still locked (needs the passphrase) or read. */
export type PickedBackup = { kind: 'locked'; bytes: Uint8Array; name: string } | { kind: 'open'; contents: BackupContents; name: string };

/** Lets the person choose a backup file. null when cancelled. */
export async function pickBackup(): Promise<PickedBackup | null> {
  const picked = await File.pickFileAsync();
  if (picked.canceled) return null;
  const opened = await openBackupFile(picked.result, await pickedFileName(picked.result));
  // The picker may hand over a copy in our cache: gone once read. Never the original elsewhere (the user's file).
  if (picked.result.uri.startsWith(Paths.cache.uri)) {
    try {
      picked.result.delete();
    } catch {
      // already gone
    }
  }
  return opened;
}

/** A backup file we know of (an automatic backup), read like a picked one. */
export async function openBackupFile(file: Pick<File, 'bytes' | 'name'>, name = file.name): Promise<PickedBackup> {
  const bytes = await file.bytes();
  return isEncryptedBackup(bytes) ? { kind: 'locked', bytes, name } : { kind: 'open', contents: readBackup(bytes), name };
}

export const unlockBackup = async (bytes: Uint8Array, passphrase: string, onProgress?: (p: number) => void) =>
  readBackup(await decryptBackup(bytes, passphrase, onProgress));

/** What restoring would do on this phone. */
export async function previewRestore(contents: BackupContents): Promise<RestorePlan> {
  const versions = (rows: { id: string; updatedAt: number; isDeleted: boolean }[]) =>
    new Map(rows.map((r) => [r.id, { updatedAt: r.updatedAt, isDeleted: r.isDeleted }]));
  const pick = { id: schema.childrenTable.id, updatedAt: schema.childrenTable.updatedAt, isDeleted: schema.childrenTable.isDeleted };
  const children = await db.select(pick).from(schema.childrenTable);
  const logs = await db
    .select({ id: schema.logsTable.id, updatedAt: schema.logsTable.updatedAt, isDeleted: schema.logsTable.isDeleted })
    .from(schema.logsTable);
  return planRestore(contents.backup, { children: versions(children), logs: versions(logs) }, Date.now());
}

/**
 * Applies a restore plan: newer rows from the backup replace or add to this phone's, newer deletions delete.
 * With `revive`, what was deleted here since the backup comes back too (a deleted child with its entries).
 * Everything changed is marked for sync, so other phones get it too.
 */
export async function restoreBackup(contents: BackupContents, plan: RestorePlan, revive: boolean) {
  if (revive) plan = { ...plan, children: [...plan.children, ...plan.revive.children], logs: [...plan.logs, ...plan.revive.logs] };
  const { photos } = contents;
  // Photos first (new files, so a failed restore only leaves unused files, which are removed).
  const written: string[] = [];
  const photoUri = (ref: string | undefined) => {
    const data = ref ? photos.get(ref) : undefined;
    if (!ref || !data) return null;
    const uri = savePhotoBytes(`restored-${uuidv7()}.${ref.split('.').pop()}`, data);
    written.push(uri);
    return uri;
  };
  const children: Child[] = plan.children.map(({ photo, ...c }) => ({
    ...c,
    photoUri: photoUri(photo),
    photoBlob: null,
    isDeleted: false,
    syncStatus: 'pending',
  }));
  const logs: LogEntry[] = plan.logs.map(({ photo, ...l }) => {
    const uri = photoUri(photo);
    return { ...l, payload: uri && l.payload.type === 'note' ? { ...l.payload, photoUri: uri } : l.payload, isDeleted: false, syncStatus: 'pending' };
  });

  const replaced: (string | null | undefined)[] = [];
  try {
    db.transaction((tx) => {
      // Import refs (Baby Buddy) are unique; one already used by another row here stays with that row.
      const refs = [...children, ...logs].flatMap((r) => (r.importRef ? [r.importRef] : []));
      const taken = new Map<string, string>();
      if (refs.length) {
        for (const r of tx.select({ id: schema.childrenTable.id, ref: schema.childrenTable.importRef }).from(schema.childrenTable).where(inArray(schema.childrenTable.importRef, refs)).all()) taken.set(r.ref!, r.id);
        for (const r of tx.select({ id: schema.logsTable.id, ref: schema.logsTable.importRef }).from(schema.logsTable).where(inArray(schema.logsTable.importRef, refs)).all()) taken.set(r.ref!, r.id);
      }
      // The first restored row with a ref claims it too, so two in one backup can't break the unique index.
      const ownRef = <T extends { id: string; importRef: string | null }>(row: T): T => {
        if (!row.importRef) return row;
        const owner = taken.get(row.importRef);
        if (owner !== undefined && owner !== row.id) return { ...row, importRef: null };
        taken.set(row.importRef, row.id);
        return row;
      };

      for (const c of children.map(ownRef)) {
        const old = tx.select({ photoUri: schema.childrenTable.photoUri }).from(schema.childrenTable).where(eq(schema.childrenTable.id, c.id)).get();
        replaced.push(old?.photoUri);
        tx.insert(schema.childrenTable).values(c).onConflictDoUpdate({ target: schema.childrenTable.id, set: c }).run();
      }
      for (const l of logs.map(ownRef)) {
        const old = tx.select({ payload: schema.logsTable.payload }).from(schema.logsTable).where(eq(schema.logsTable.id, l.id)).get();
        if (old) replaced.push(notePhoto(old.payload));
        tx.insert(schema.logsTable).values(l).onConflictDoUpdate({ target: schema.logsTable.id, set: l }).run();
      }
      // Deletions scrub the row like deleting it here would (a child's entries go with it).
      for (const d of plan.deletions) {
        if (d.kind === 'child') {
          const old = tx.select().from(schema.childrenTable).where(eq(schema.childrenTable.id, d.id)).get();
          replaced.push(old?.photoUri);
          for (const n of tx.select({ payload: schema.logsTable.payload }).from(schema.logsTable).where(eq(schema.logsTable.childId, d.id)).all()) {
            replaced.push(notePhoto(n.payload));
          }
          const row = childTombstone(d.id, d.updatedAt, 'pending');
          tx.update(schema.childrenTable).set(row).where(eq(schema.childrenTable.id, d.id)).run();
          for (const l of tx.select({ id: schema.logsTable.id, logType: schema.logsTable.logType }).from(schema.logsTable).where(eq(schema.logsTable.childId, d.id)).all()) {
            tx.update(schema.logsTable)
              .set(deletedLog(l.logType, { importRef: null, updatedAt: Date.now(), syncStatus: 'pending' }))
              .where(eq(schema.logsTable.id, l.id))
              .run();
          }
          tx.delete(schema.remindersTable).where(eq(schema.remindersTable.childId, d.id)).run();
        } else {
          const old = tx.select().from(schema.logsTable).where(eq(schema.logsTable.id, d.id)).get();
          if (!old) continue;
          replaced.push(notePhoto(old.payload));
          tx.update(schema.logsTable)
            .set(deletedLog(old.logType, { importRef: null, updatedAt: d.updatedAt, syncStatus: 'pending' }))
            .where(eq(schema.logsTable.id, d.id))
            .run();
        }
      }
    });
  } catch (e) {
    for (const uri of written) deletePhoto(uri);
    throw e;
  }

  for (const uri of replaced) if (uri && !written.includes(uri)) deletePhoto(uri);
  await reloadAfterRestore();
  requestSync(0);
  return { children: children.length, logs: logs.length, deletions: plan.deletions.length, photos: written.length };
}

async function reloadAfterRestore() {
  await useChildStore.getState().hydrate();
  const settings = useSettingsStore.getState();
  const kids = useChildStore.getState().children;
  const active = kids.find((c) => c.id === settings.activeChildId) ?? kids[0];
  if (active && active.id !== settings.activeChildId) await settings.set('activeChildId', active.id);
  if (active) await useLogStore.getState().loadLogs(active.id);
  else noChildLeft();
}
