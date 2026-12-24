import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEntry } from '@subby/shared';
import { clearDb } from '../test/memoryDb';

// The phone's files: the cache, the photo folder, Downloads, the share sheet and the file picker. The database,
// stores and the backup format itself are real.
vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
vi.mock('expo-localization', () => ({ getLocales: () => [], getCalendars: () => [] }));
const phone = vi.hoisted(() => ({
  cache: new Map<string, Uint8Array>(),
  photos: new Map<string, Uint8Array>(),
  downloads: null as { saveToDownloads: (uri: string, name: string, mime: string) => Promise<string> } | null,
  picked: null as { uri: string; name: string; bytes: Uint8Array } | null,
  /** What the content provider calls a picked file (Android's picker hands over content:// uris). */
  providerNames: new Map<string, string>(),
  deletedPicks: [] as string[],
}));
vi.mock('expo-file-system', () => {
  class File {
    readonly uri: string;
    constructor(dir: { uri: string }, name: string) {
      this.uri = `${dir.uri}${name}`;
    }
    get exists() {
      return phone.cache.has(this.uri);
    }
    create() {
      phone.cache.set(this.uri, new Uint8Array());
    }
    write(bytes: Uint8Array) {
      phone.cache.set(this.uri, bytes);
    }
    delete() {
      phone.cache.delete(this.uri);
    }
    static async pickFileAsync() {
      const p = phone.picked;
      if (!p) return { canceled: true };
      return { canceled: false, result: { uri: p.uri, name: p.name, bytes: async () => p.bytes, delete: () => phone.deletedPicks.push(p.uri) } };
    }
  }
  return { File, Paths: { cache: { uri: 'file:///cache/' } } };
});
const sharing = vi.hoisted(() => ({ shareAsync: vi.fn(async (_uri: string, _opts: object) => {}) }));
vi.mock('expo-sharing', () => sharing);
vi.mock('../modules/subby-downloads', () => ({
  get downloads() {
    return phone.downloads;
  },
  pickedFileName: async (file: { uri: string; name: string }) => phone.providerNames.get(file.uri) ?? file.name,
}));
vi.mock('./photos', () => ({
  readPhotoBytes: async (ref: string) => phone.photos.get(ref) ?? null,
  savePhotoBytes: (name: string, data: Uint8Array) => (phone.photos.set(name, data), name),
  deletePhoto: (ref: string | null | undefined) => void (ref && phone.photos.delete(ref)),
}));
const engine = vi.hoisted(() => ({ requestSync: vi.fn(), noChildLeft: vi.fn() }));
vi.mock('./sync/engine', () => engine);

const { db, schema } = await import('../db/client');
const { useChildStore } = await import('../store/useChildStore');
const { useLogStore } = await import('../store/useLogStore');
const { useSettingsStore } = await import('../store/useSettingsStore');
const backup = await import('./backup');

const NOW = new Date('2026-11-28T12:00:00+01:00').getTime();
const photo = (n: number) => new Uint8Array(64).fill(n);
const children = () => db.select().from(schema.childrenTable).all();
const logs = () => db.select().from(schema.logsTable).all();
const log = (id: string) => logs().find((l) => l.id === id);

/** Ada with a photo, a bottle, a note with a photo and a deleted diaper. */
async function seedPhone() {
  phone.photos.set('ada.jpg', photo(1));
  phone.photos.set('smile.jpg', photo(2));
  const ada = await useChildStore.getState().addChild({ name: 'Ada', birthDate: '2026-05-01', photoUri: 'ada.jpg' });
  await useSettingsStore.getState().set('activeChildId', ada.id);
  await useLogStore.getState().loadLogs(ada.id);
  const bottle = await useLogStore.getState().addLog({ type: 'feed', method: 'bottle', amountMl: 120 });
  const note = await useLogStore.getState().addLog({ type: 'note', text: 'First smile', photoUri: 'smile.jpg' });
  const diaper = await useLogStore.getState().addLog({ type: 'diaper', condition: 'wet' });
  await useLogStore.getState().softDeleteLog(diaper.id);
  return { ada, bottle, note, diaper };
}

/** Saves a backup the way Android does and returns the file's bytes. */
async function backUp(passphrase: string | null = null) {
  let saved: Uint8Array | undefined;
  phone.downloads = { saveToDownloads: async (uri) => ((saved = phone.cache.get(uri)), 'subby-backup.zip') };
  await backup.saveBackup(passphrase);
  return saved!;
}

/** Picks `bytes` as a file the person chose, reads it and plans the restore. */
async function pick(bytes: Uint8Array, uri = 'content://downloads/subby-backup.zip') {
  phone.picked = { uri, name: 'subby-backup.zip', bytes };
  const picked = await backup.pickBackup();
  if (picked?.kind !== 'open') throw new Error(`expected an open backup, got ${picked?.kind}`);
  return { contents: picked.contents, plan: await backup.previewRestore(picked.contents) };
}

/** A fresh install: nothing on the phone. */
function wipePhone() {
  clearDb(db as never);
  phone.photos.clear();
  useChildStore.setState({ children: [] });
  useLogStore.setState({ activeChildId: null, logs: [], loadedSince: 0, revision: 0 });
  useSettingsStore.setState({ activeChildId: null });
}

beforeEach(() => {
  wipePhone();
  phone.cache.clear();
  phone.downloads = null;
  phone.picked = null;
  phone.providerNames.clear();
  phone.deletedPicks = [];
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

describe('saving a backup', () => {
  it('saves straight to Downloads on Android, counting live rows, and leaves nothing in the cache', async () => {
    await seedPhone();
    const saveToDownloads = vi.fn(async (_uri: string, name: string, _mime: string) => name);
    phone.downloads = { saveToDownloads };
    const result = await backup.saveBackup(null);
    expect(result).toEqual({ children: 1, logs: 2, photos: 2, savedAs: 'subby-backup-2026-11-28.zip' });
    expect(saveToDownloads).toHaveBeenCalledWith('file:///cache/subby-backup-2026-11-28.zip', 'subby-backup-2026-11-28.zip', 'application/zip');
    expect(phone.cache.size).toBe(0);
  });

  it('opens the share sheet elsewhere (iOS), and cleans up even when sharing fails', async () => {
    await seedPhone();
    expect((await backup.saveBackup(null)).savedAs).toBeNull();
    expect(sharing.shareAsync).toHaveBeenCalledWith('file:///cache/subby-backup-2026-11-28.zip', expect.objectContaining({ mimeType: 'application/zip', UTI: 'public.zip-archive' }));
    sharing.shareAsync.mockRejectedValueOnce(new Error('share sheet closed'));
    await expect(backup.saveBackup(null)).rejects.toThrow('share sheet closed');
    expect(phone.cache.size).toBe(0);
  });

  it('leaves out a photo whose file is gone', async () => {
    await seedPhone();
    phone.photos.delete('smile.jpg');
    phone.downloads = { saveToDownloads: async (_u, name) => name };
    expect((await backup.saveBackup(null)).photos).toBe(1);
  });
});

describe('restoring', () => {
  it('brings everything back onto a fresh install, photos too, as pending for sync', async () => {
    const { ada, bottle, note, diaper } = await seedPhone();
    const file = await backUp();
    wipePhone();

    const { contents, plan } = await pick(file);
    expect([plan.children.length, plan.logs.length, plan.deletions.length]).toEqual([1, 2, 0]);
    expect(await backup.restoreBackup(contents, plan, false)).toEqual({ children: 1, logs: 2, deletions: 0, photos: 2 });

    const child = children()[0]!;
    expect(child).toMatchObject({ id: ada.id, name: 'Ada', syncStatus: 'pending', isDeleted: false, photoBlob: null });
    expect(phone.photos.get(child.photoUri!)).toEqual(photo(1));
    expect(child.photoUri).toMatch(/^restored-.*\.jpg$/);
    expect(log(bottle.id)).toMatchObject({ payload: { amountMl: 120 }, syncStatus: 'pending' });
    const restoredNote = log(note.id)!.payload as { photoUri: string };
    expect(phone.photos.get(restoredNote.photoUri)).toEqual(photo(2));
    // A deleted entry isn't brought back on a fresh install (nothing to delete either).
    expect(log(diaper.id)).toBeUndefined();
    // The screens show it, with the child active, and sync was asked to push it.
    expect(useSettingsStore.getState().activeChildId).toBe(ada.id);
    expect(useLogStore.getState().logs.map((l) => l.id).sort()).toEqual([bottle.id, note.id].sort());
    expect(engine.requestSync).toHaveBeenCalledWith(0);
  });

  it('keeps what is newer here, takes what is newer in the backup, and applies newer deletions', async () => {
    const { bottle, note } = await seedPhone();
    const sleep = await useLogStore.getState().addLog({ type: 'sleep' }, { startedAt: NOW - 3600_000, endedAt: NOW });
    const file = await backUp();
    // Since the backup: the bottle was edited here (newer), and the note carries an edit older than the backup's copy
    // (a clock that was off). The sleep is the same in both, so it's left alone.
    vi.setSystemTime(NOW + 60_000);
    await useLogStore.getState().updateLog(bottle.id, { payload: { amountMl: 90 } });
    db.update(schema.logsTable).set({ payload: { type: 'note', text: 'edited long ago', photoUri: 'smile.jpg' }, updatedAt: NOW - 1 }).where(eqId(note.id)).run();

    const { contents, plan } = await pick(file);
    expect(plan.logs.map((l) => l.id)).toEqual([note.id]);
    await backup.restoreBackup(contents, plan, false);
    expect(log(bottle.id)?.payload).toMatchObject({ amountMl: 90 });
    expect(log(note.id)?.payload).toMatchObject({ text: 'First smile' });
    expect(log(sleep.id)?.isDeleted).toBe(false);
    // The note's old photo file was replaced by the restored one.
    expect(phone.photos.has('smile.jpg')).toBe(false);
  });

  it('applies a deletion from the backup that is newer than the entry here, scrubbing it', async () => {
    const { ada } = await seedPhone();
    const gone = await useLogStore.getState().addLog({ type: 'note', text: 'private', photoUri: 'smile.jpg' });
    vi.setSystemTime(NOW + 60_000);
    await useLogStore.getState().softDeleteLog(gone.id);
    const file = await backUp();
    // This phone still has it live, from before the deletion (restored to an older state, say).
    db.update(schema.logsTable).set({ isDeleted: false, payload: { type: 'note', text: 'private', photoUri: 'kept.jpg' }, updatedAt: NOW }).where(eqId(gone.id)).run();
    phone.photos.set('kept.jpg', photo(9));

    const { contents, plan } = await pick(file);
    expect(plan.deletions).toEqual([{ kind: 'log', id: gone.id, updatedAt: NOW + 60_000 }]);
    await backup.restoreBackup(contents, plan, false);
    expect(log(gone.id)).toMatchObject({ isDeleted: true, payload: { type: 'note' }, syncStatus: 'pending' });
    expect(phone.photos.has('kept.jpg')).toBe(false);
    expect(children()[0]?.id).toBe(ada.id);
  });

  it('brings back a child deleted here since the backup only when asked, entries included', async () => {
    const { ada, bottle } = await seedPhone();
    const file = await backUp();
    vi.setSystemTime(NOW + 60_000);
    await useChildStore.getState().deleteChild(ada.id);

    const without = await pick(file);
    expect(without.plan.revive.children.map((c) => c.id)).toEqual([ada.id]);
    await backup.restoreBackup(without.contents, without.plan, false);
    expect(children()[0]?.isDeleted).toBe(true);
    expect(engine.noChildLeft).toHaveBeenCalled();

    const again = await pick(file);
    await backup.restoreBackup(again.contents, again.plan, true);
    expect(children()[0]).toMatchObject({ name: 'Ada', isDeleted: false, syncStatus: 'pending' });
    expect(log(bottle.id)).toMatchObject({ isDeleted: false, payload: { amountMl: 120 } });
    expect(useChildStore.getState().children.map((c) => c.id)).toEqual([ada.id]);
  });

  it('deletes a child from the backup with its entries and reminders', async () => {
    const { ada, bottle } = await seedPhone();
    db.insert(schema.remindersTable).values({ id: 'r1', childId: ada.id, kind: 'feed', label: 'Feed', updatedAt: 0 }).run();
    const live = children()[0]!;
    vi.setSystemTime(NOW + 60_000);
    await useChildStore.getState().deleteChild(ada.id);
    const file = await backUp();
    // Back to the child as it was here before the deletion.
    db.update(schema.childrenTable).set({ ...live, photoUri: 'ada.jpg' }).where(eqChild(ada.id)).run();
    db.update(schema.logsTable).set({ isDeleted: false, payload: { type: 'feed', method: 'bottle', amountMl: 120 } }).where(eqId(bottle.id)).run();
    db.insert(schema.remindersTable).values({ id: 'r2', childId: ada.id, kind: 'feed', label: 'Feed', updatedAt: 0 }).run();
    phone.photos.set('ada.jpg', photo(1));

    const { contents, plan } = await pick(file);
    expect(plan.deletions.map((d) => d.kind)).toContain('child');
    await backup.restoreBackup(contents, plan, false);
    expect(children()[0]).toMatchObject({ isDeleted: true, name: '', syncStatus: 'pending' });
    expect(log(bottle.id)).toMatchObject({ isDeleted: true, payload: { type: 'feed' } });
    expect(db.select().from(schema.remindersTable).all()).toEqual([]);
    expect(phone.photos.has('ada.jpg')).toBe(false);
  });

  it("leaves a Baby Buddy import ref with the row here that already has it", async () => {
    const { ada } = await seedPhone();
    const imported = { ...(await useLogStore.getState().addLog({ type: 'diaper', condition: 'wet' })), importRef: 'babybuddy:bb:changes:1' };
    db.update(schema.logsTable).set({ importRef: imported.importRef }).where(eqId(imported.id)).run();
    const file = await backUp();
    wipePhone();
    // Here, another entry was imported with the same ref meanwhile.
    db.insert(schema.childrenTable).values({ ...ada, photoUri: null, updatedAt: 1 }).run();
    db.insert(schema.logsTable).values({ ...imported, id: 'here', updatedAt: 1 } as LogEntry).run();

    const { contents, plan } = await pick(file);
    await backup.restoreBackup(contents, plan, false);
    expect(log(imported.id)?.importRef).toBeNull();
    expect(log('here')?.importRef).toBe('babybuddy:bb:changes:1');
  });

  it('writes nothing, and removes the photos it wrote, when the restore fails', async () => {
    await seedPhone();
    const file = await backUp();
    wipePhone();
    const { contents, plan } = await pick(file);
    // A row the database refuses (NOT NULL), after the photos were written.
    const broken = { ...plan, logs: [...plan.logs, { ...plan.logs[0]!, id: 'broken', startedAt: null as never }] };
    await expect(backup.restoreBackup(contents, broken, false)).rejects.toThrow();
    expect([children().length, logs().length, phone.photos.size]).toEqual([0, 0, 0]);
  });
});

describe('picking a backup', () => {
  it('is nothing when cancelled', async () => {
    expect(await backup.pickBackup()).toBeNull();
  });

  it("deletes the picker's copy in our cache, never the person's own file", async () => {
    await seedPhone();
    const file = await backUp();
    await pick(file, 'file:///cache/DocumentPicker/subby-backup.zip');
    await pick(file, 'content://downloads/subby-backup.zip');
    expect(phone.deletedPicks).toEqual(['file:///cache/DocumentPicker/subby-backup.zip']);
  });

  it('shows the name the person picked, not the end of a content:// uri', async () => {
    await seedPhone();
    const file = await backUp('correct horse');
    const uri = 'content://com.android.providers.downloads.documents/document/msf%3A29';
    phone.providerNames.set(uri, 'subby-backup-2026-12-24.subby');
    phone.picked = { uri, name: 'msf:29', bytes: file };
    expect((await backup.pickBackup())?.name).toBe('subby-backup-2026-12-24.subby');
  });

  it('asks for the passphrase of an encrypted backup, and opens it only with the right one', async () => {
    await seedPhone();
    const file = await backUp('correct horse');
    expect(file.length).toBeGreaterThan(0);
    phone.picked = { uri: 'content://x/subby-backup.subby', name: 'subby-backup.subby', bytes: file };
    const picked = await backup.pickBackup();
    expect(picked?.kind).toBe('locked');
    const bytes = (picked as { bytes: Uint8Array }).bytes;
    await expect(backup.unlockBackup(bytes, 'wrong horse')).rejects.toThrow();
    const contents = await backup.unlockBackup(bytes, 'correct horse');
    expect(contents.backup.children.map((c) => c.name)).toEqual(['Ada']);
  });

  it("refuses a file that isn't a backup", async () => {
    phone.picked = { uri: 'content://x/holiday.jpg', name: 'holiday.jpg', bytes: photo(3) };
    await expect(backup.pickBackup()).rejects.toThrow();
  });
});

// Row filters for the direct database edits above.
import { eq } from 'drizzle-orm';
function eqId(id: string) {
  return eq(schema.logsTable.id, id);
}
function eqChild(id: string) {
  return eq(schema.childrenTable.id, id);
}
