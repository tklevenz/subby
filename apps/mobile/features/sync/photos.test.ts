import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Child, LogEntry, LogPayload, PhotoBlob } from '@subby/shared';
import { decryptFile, encryptFile, fromBase64, newSymmetricKey, toBase64 } from '@subby/shared/crypto';
import { MAX_BLOB_BYTES } from '@subby/shared/sync';
import { clearDb } from '../../test/memoryDb';

vi.mock('../../db/client', async () => (await import('../../test/memoryDb')).memoryDb());
vi.mock('expo/fetch', () => ({ fetch: globalThis.fetch }));
vi.hoisted(() => Object.assign(globalThis, { __DEV__: false }));
// The phone's photo files.
const files = vi.hoisted(() => new Map<string, Uint8Array>());
const sizes = vi.hoisted(() => new Map<string, number>());
vi.mock('../photos', () => ({
  photoSize: (ref: string) => sizes.get(ref) ?? files.get(ref)?.length ?? null,
  readPhotoBytes: async (ref: string) => files.get(ref) ?? null,
  savePhotoBytes: (name: string, data: Uint8Array) => (files.set(name, data), name),
  deletePhoto: (ref: string | null | undefined) => void (ref && files.delete(ref)),
}));

const { db, schema } = await import('../../db/client');
const { SyncHttpError } = await import('./api');
const photos = await import('./photos');

/** The server's photo store, and what it answers next (an error per call, in order). */
const blobs = new Map<string, Uint8Array>();
let refusals: number[] = [];
const refuse = () => {
  const status = refusals.shift();
  if (status !== undefined) throw new SyncHttpError(status, `HTTP ${status}`);
};
const api = {
  putBlob: vi.fn(async (id: string, data: Uint8Array) => {
    refuse();
    blobs.set(id, data);
  }),
  getBlob: vi.fn(async (id: string) => {
    refuse();
    return blobs.get(id) ?? null;
  }),
} as unknown as import('./api').SyncSession & { putBlob: ReturnType<typeof vi.fn>; getBlob: ReturnType<typeof vi.fn> };

const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);
const uuid = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
/** A photo already on the server, as another phone put it there. */
function serverPhoto(n: number, data = bytes(100, n)): PhotoBlob {
  const key = newSymmetricKey();
  blobs.set(uuid(n), encryptFile(key, data));
  return { id: uuid(n), key: toBase64(key) };
}
const opened = (blob: PhotoBlob) => decryptFile(fromBase64(blob.key), blobs.get(blob.id)!);

function child(id: string, extra: Partial<Child> = {}): Child {
  const row = {
    id, name: 'Ada', birthDate: '2026-05-01', birthTime: null, dueDate: null, sex: null, photoUri: null, photoBlob: null,
    updatedAt: 1000, isDeleted: false, syncStatus: 'pending', importRef: null, ...extra,
  } as Child;
  db.insert(schema.childrenTable).values(row).run();
  return row;
}
function note(id: string, payload: Partial<Extract<LogPayload, { type: 'note' }>>, extra: Partial<LogEntry> = {}): LogEntry {
  const row: LogEntry = {
    id, childId: 'c', logType: 'note', startedAt: 1, endedAt: null, updatedAt: 1000, isDeleted: false, syncStatus: 'pending',
    importRef: null, createdBy: null, payload: { type: 'note', text: 'hi', ...payload } as LogPayload, ...extra,
  };
  db.insert(schema.logsTable).values(row).run();
  return row;
}
const childRow = (id: string) => db.select().from(schema.childrenTable).all().find((r) => r.id === id)!;
const noteRow = (id: string) => db.select().from(schema.logsTable).all().find((r) => r.id === id)!;

beforeEach(() => {
  clearDb(db as never);
  files.clear();
  sizes.clear();
  blobs.clear();
  refusals = [];
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('uploadPhotos', () => {
  it('encrypts each new photo with its own key and records the reference on the row, version untouched', async () => {
    files.set('ada.jpg', bytes(300, 1));
    files.set('smile.jpg', bytes(200, 2));
    const children = [child('c1', { photoUri: 'ada.jpg' })];
    const logs = [note('n1', { photoUri: 'smile.jpg' })];
    expect(await photos.uploadPhotos(api, children, logs)).toEqual({ changed: true, busy: [] });

    const childBlob = childRow('c1').photoBlob!;
    const noteBlob = (noteRow('n1').payload as { photoBlob: PhotoBlob }).photoBlob;
    expect(opened(childBlob)).toEqual(bytes(300, 1));
    expect(opened(noteBlob)).toEqual(bytes(200, 2));
    expect(childBlob.key).not.toBe(noteBlob.key);
    expect([childRow('c1').updatedAt, noteRow('n1').updatedAt]).toEqual([1000, 1000]);
    // The rows being pushed carry it too.
    expect(children[0]!.photoBlob).toEqual(childBlob);
  });

  it('leaves the reference for the next push when the row was edited meanwhile', async () => {
    files.set('ada.jpg', bytes(10));
    const read = child('c1', { photoUri: 'ada.jpg' });
    db.update(schema.childrenTable).set({ updatedAt: 2000 }).run();
    await photos.uploadPhotos(api, [read], []);
    expect(childRow('c1').photoBlob).toBeNull();
  });

  it('forgets a photo whose file is gone, so the entry syncs without it', async () => {
    const result = await photos.uploadPhotos(api, [child('c1', { photoUri: 'gone.jpg' })], [note('n1', { photoUri: 'gone.jpg' })]);
    expect(result.changed).toBe(true);
    expect(childRow('c1').photoUri).toBeNull();
    expect(noteRow('n1').payload).toEqual({ type: 'note', text: 'hi' });
    expect(api.putBlob).not.toHaveBeenCalled();
  });

  it.each([
    ['too large to sync', () => sizes.set('big.jpg', MAX_BLOB_BYTES)],
    ['refused for a full allowance (403)', () => (refusals = [403])],
    ['refused as too large by the server (413)', () => (refusals = [413])],
  ])('keeps a photo on this phone that is %s, and the entry syncs without it', async (_, setUp) => {
    files.set('big.jpg', bytes(10));
    setUp();
    const row = note('n1', { photoUri: 'big.jpg' });
    expect(await photos.uploadPhotos(api, [], [row])).toEqual({ changed: false, busy: [] });
    expect(noteRow('n1').payload).toEqual({ type: 'note', text: 'hi', photoUri: 'big.jpg' });
  });

  it('holds the rows whose photo a busy server (429) didn’t take, asking only once', async () => {
    files.set('a.jpg', bytes(10));
    files.set('b.jpg', bytes(10));
    refusals = [429];
    const rows = [child('a', { photoUri: 'a.jpg' }), child('b', { photoUri: 'b.jpg' })];
    expect(await photos.uploadPhotos(api, rows, [])).toEqual({ changed: false, busy: ['a', 'b'] });
    expect(api.putBlob).toHaveBeenCalledTimes(1);
    expect(rows.every((r) => r.photoBlob === null && r.photoUri)).toBe(true);
  });

  it('fails the run on other errors', async () => {
    files.set('a.jpg', bytes(10));
    refusals = [500];
    await expect(photos.uploadPhotos(api, [child('a', { photoUri: 'a.jpg' })], [])).rejects.toThrow('HTTP 500');
  });

  it('skips rows that need no upload', async () => {
    files.set('a.jpg', bytes(10));
    const done = await photos.uploadPhotos(api, [child('synced', { photoUri: 'a.jpg', photoBlob: serverPhoto(1) }), child('none')], [note('plain', {})]);
    expect(done).toEqual({ changed: false, busy: [] });
    expect(api.putBlob).not.toHaveBeenCalled();
  });
});

describe('downloadPhotos', () => {
  it("saves the photos other phones synced, under their blob id, and counts them", async () => {
    const portrait = serverPhoto(1, bytes(50, 1));
    const smile = serverPhoto(2, bytes(60, 2));
    child('c1', { photoBlob: portrait, syncStatus: 'synced' });
    note('n1', { photoBlob: smile }, { syncStatus: 'synced' });
    const progress: number[] = [];
    expect(await photos.downloadPhotos(api, (d) => progress.push(d))).toBe(2);
    expect(progress).toEqual([1, 2]);
    expect(childRow('c1')).toMatchObject({ photoUri: `${uuid(1)}.jpg`, syncStatus: 'synced', updatedAt: 1000 });
    expect(noteRow('n1').payload).toMatchObject({ photoUri: `${uuid(2)}.jpg`, photoBlob: smile });
    expect(files.get(`${uuid(1)}.jpg`)).toEqual(bytes(50, 1));
    // Next run: nothing left to fetch.
    expect(await photos.downloadPhotos(api, () => {})).toBe(0);
    expect(api.getBlob).toHaveBeenCalledTimes(2);
  });

  it('never takes a blob id that isn’t a UUID (it becomes a file name)', async () => {
    child('c1', { photoBlob: { id: '../../evil', key: 'AAAA' } });
    expect(await photos.downloadPhotos(api, () => {})).toBe(0);
    expect(api.getBlob).not.toHaveBeenCalled();
  });

  it("skips a photo the server no longer has, or that doesn't decrypt, without stopping the others", async () => {
    child('gone', { photoBlob: { id: uuid(9), key: toBase64(newSymmetricKey()) } });
    const damaged = serverPhoto(2);
    blobs.set(damaged.id, bytes(80));
    note('damaged', { photoBlob: damaged });
    const fine = serverPhoto(3);
    note('fine', { photoBlob: fine });
    expect(await photos.downloadPhotos(api, () => {})).toBe(1);
    expect(childRow('gone').photoUri).toBeNull();
    expect(noteRow('damaged').payload).not.toHaveProperty('photoUri');
    expect(noteRow('fine').payload).toHaveProperty('photoUri', `${uuid(3)}.jpg`);
  });

  it('drops the file when a newer version with another photo arrived while it downloaded', async () => {
    const old = serverPhoto(1);
    child('c1', { photoBlob: old });
    api.getBlob.mockImplementationOnce(async (id: string) => {
      db.update(schema.childrenTable).set({ photoBlob: serverPhoto(2) }).run();
      return blobs.get(id)!;
    });
    expect(await photos.downloadPhotos(api, () => {})).toBe(0);
    expect(childRow('c1').photoUri).toBeNull();
    expect(files.size).toBe(0);
  });

  it('leaves the rest for the next run when the server is busy, and fails on other errors', async () => {
    child('a', { photoBlob: serverPhoto(1) });
    note('b', { photoBlob: serverPhoto(2) });
    refusals = [429];
    expect(await photos.downloadPhotos(api, () => {})).toBe(0);
    expect(api.getBlob).toHaveBeenCalledTimes(1);
    refusals = [500];
    await expect(photos.downloadPhotos(api, () => {})).rejects.toThrow('HTTP 500');
  });
});

describe('uploadPhotosAsTheyAre (a restored server)', () => {
  it('uploads every photo again under its own id and key, so the records stay as they are', async () => {
    const blob = { id: uuid(1), key: toBase64(newSymmetricKey()) };
    files.set('ada.jpg', bytes(40, 4));
    files.set('smile.jpg', bytes(30, 3));
    child('c1', { photoUri: 'ada.jpg', photoBlob: blob });
    note('n1', { photoUri: 'smile.jpg', photoBlob: { id: uuid(2), key: blob.key } });
    note('missing', { photoUri: 'gone.jpg', photoBlob: { id: uuid(3), key: blob.key } });
    child('local-only', { photoUri: 'ada.jpg' }); // never synced: not this function's job
    const progress: number[] = [];
    await photos.uploadPhotosAsTheyAre(api, (d) => progress.push(d));
    expect([...blobs.keys()].sort()).toEqual([uuid(1), uuid(2)]);
    expect(opened(blob)).toEqual(bytes(40, 4));
    expect(progress).toEqual([1, 2]);
  });

  it('waits for a busy server a few times, then gives up', async () => {
    vi.useFakeTimers();
    files.set('ada.jpg', bytes(10));
    child('c1', { photoUri: 'ada.jpg', photoBlob: { id: uuid(1), key: toBase64(newSymmetricKey()) } });
    refusals = [429, 429];
    const done = photos.uploadPhotosAsTheyAre(api, () => {});
    await vi.runAllTimersAsync();
    await done;
    expect(api.putBlob).toHaveBeenCalledTimes(3);

    refusals = [429, 429, 429, 429, 429];
    const failing = photos.uploadPhotosAsTheyAre(api, () => {}).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    expect(await failing).toMatchObject({ status: 429 });
  });

  it('tolerates a photo the restored server still has or has no room for, only when asked to', async () => {
    files.set('ada.jpg', bytes(10));
    child('c1', { photoUri: 'ada.jpg', photoBlob: { id: uuid(1), key: toBase64(newSymmetricKey()) } });
    refusals = [409];
    await photos.uploadPhotosAsTheyAre(api, () => {}, true);
    refusals = [409];
    await expect(photos.uploadPhotosAsTheyAre(api, () => {})).rejects.toMatchObject({ status: 409 });
  });
});

describe('photo references and another family', () => {
  it('forgets the references (all, those with a file here, or pending ones) so photos go up to the new family', async () => {
    const blob = serverPhoto(1);
    child('local', { photoUri: 'a.jpg', photoBlob: blob, syncStatus: 'synced' });
    child('remote', { photoBlob: blob, syncStatus: 'pending' });
    note('local-note', { photoUri: 'a.jpg', photoBlob: blob }, { syncStatus: 'synced' });
    note('remote-note', { photoBlob: blob }, { syncStatus: 'synced' });

    await photos.forgetPhotoUploads({ onlyPending: true });
    expect([childRow('local').photoBlob, childRow('remote').photoBlob]).toEqual([blob, null]);

    await photos.forgetPhotoUploads({ onlyLocal: true });
    expect(childRow('local').photoBlob).toBeNull();
    expect(noteRow('local-note').payload).toEqual({ type: 'note', text: 'hi', photoUri: 'a.jpg' });
    expect(noteRow('remote-note').payload).toHaveProperty('photoBlob');

    await photos.forgetPhotoUploads();
    expect(noteRow('remote-note').payload).toEqual({ type: 'note', text: 'hi' });
  });

  it('queues photos that never went up as a newer edit, so the next push carries them', async () => {
    vi.useFakeTimers({ now: 5000, toFake: ['Date'] });
    child('c1', { photoUri: 'a.jpg', syncStatus: 'synced' });
    child('has-blob', { photoUri: 'a.jpg', photoBlob: serverPhoto(1), syncStatus: 'synced' });
    child('deleted', { photoUri: 'a.jpg', isDeleted: true, syncStatus: 'synced' });
    note('n1', { photoUri: 'a.jpg' }, { syncStatus: 'synced' });
    note('no-photo', {}, { syncStatus: 'synced' });
    await photos.queueUnsyncedPhotos();
    expect(childRow('c1')).toMatchObject({ syncStatus: 'pending', updatedAt: 5000 });
    expect(noteRow('n1')).toMatchObject({ syncStatus: 'pending', updatedAt: 5000 });
    for (const id of ['has-blob', 'deleted']) expect(childRow(id).syncStatus).toBe('synced');
    expect(noteRow('no-photo').syncStatus).toBe('synced');
  });
});
