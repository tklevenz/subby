import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEntry, LogPayload } from '@subby/shared';
import { clearDb } from '../test/memoryDb';

vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
const photos = vi.hoisted(() => ({ deletePhoto: vi.fn() }));
vi.mock('../features/photos', () => photos);

const { db, schema } = await import('../db/client');
const { useChildStore, countChildLogs, childSummary } = await import('./useChildStore');

const NOW = new Date('2026-11-20T12:00:00+01:00').getTime();
const BLOB = { id: '0190e2c8-0000-7000-8000-000000000000', key: 'k' };
const store = () => useChildStore.getState();
const childRow = (id: string) => db.select().from(schema.childrenTable).all().find((c) => c.id === id);
const logRows = () => db.select().from(schema.logsTable).all();

let n = 0;
function seedLog(childId: string, payload: LogPayload, extra: Partial<LogEntry> = {}) {
  const entry: LogEntry = {
    id: `log-${++n}`, childId, logType: payload.type, startedAt: NOW - n * 1000, endedAt: null, updatedAt: 0,
    isDeleted: false, syncStatus: 'synced', importRef: null, createdBy: null, payload, ...extra,
  };
  db.insert(schema.logsTable).values(entry).run();
  return entry;
}

beforeEach(() => {
  clearDb(db as never);
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  photos.deletePhoto.mockClear();
  useChildStore.setState({ children: [], writeRevision: 0 });
});

describe('addChild', () => {
  it('saves the child as pending, with empty optional fields', async () => {
    const child = await store().addChild({ name: 'Ada', birthDate: '2026-05-01' });
    expect(childRow(child.id)).toMatchObject({ name: 'Ada', birthDate: '2026-05-01', birthTime: null, sex: null, syncStatus: 'pending', isDeleted: false, updatedAt: NOW });
    expect(store().children).toEqual([child]);
  });

  it("gives the first child the entries logged before any child existed, but not a deleted child's", async () => {
    const orphan = seedLog('placeholder', { type: 'diaper', condition: 'wet' });
    // A child deleted on this phone earlier: its tombstone row stays, and so do its (scrubbed) entries.
    db.insert(schema.childrenTable).values({ id: 'ghost', name: '', birthDate: '', isDeleted: true, updatedAt: 0 }).run();
    const ghostLog = seedLog('ghost', { type: 'sleep' }, { isDeleted: true });

    const first = await store().addChild({ name: 'Ada', birthDate: '2026-05-01' });
    const rows = logRows();
    expect(rows.find((r) => r.id === orphan.id)).toMatchObject({ childId: first.id, syncStatus: 'pending' });
    expect(rows.find((r) => r.id === ghostLog.id)?.childId).toBe('ghost');

    // Only the first child: later ones leave entries where they are.
    const later = seedLog('placeholder-3', { type: 'diaper', condition: 'wet' });
    await store().addChild({ name: 'Bo', birthDate: '2027-01-01' });
    expect(logRows().find((r) => r.id === later.id)?.childId).toBe('placeholder-3');
  });
});

describe('hydrate', () => {
  it('loads the children oldest first, without deleted ones', async () => {
    const young = await store().addChild({ name: 'Young', birthDate: '2026-05-01' });
    const old = await store().addChild({ name: 'Old', birthDate: '2024-02-01' });
    const gone = await store().addChild({ name: 'Gone', birthDate: '2025-01-01' });
    await store().deleteChild(gone.id);
    useChildStore.setState({ children: [] });
    await store().hydrate();
    expect(store().children.map((c) => c.id)).toEqual([old.id, young.id]);
  });
});

describe('writeRevision', () => {
  it('counts the writes to sync (add, edit, delete), never a reload', async () => {
    const ada = await store().addChild({ name: 'Ada', birthDate: '2026-05-01' });
    await store().updateChild(ada.id, { name: 'Ada Lovelace' });
    await store().hydrate(); // a run applied something: nothing new to send
    await store().deleteChild(ada.id);
    await store().hydrate();
    expect(store().writeRevision).toBe(3);
  });
});

describe('updateChild', () => {
  it('drops the synced photo and deletes the old file when the photo changes', async () => {
    const child = await store().addChild({ name: 'Ada', birthDate: '2026-05-01', photoUri: 'old.jpg' });
    db.update(schema.childrenTable).set({ photoBlob: BLOB }).run();
    useChildStore.setState({ children: [{ ...child, photoBlob: BLOB }] });
    vi.setSystemTime(NOW + 1000);

    await store().updateChild(child.id, { photoUri: 'new.jpg' });
    expect(childRow(child.id)).toMatchObject({ photoUri: 'new.jpg', photoBlob: null, updatedAt: NOW + 1000, syncStatus: 'pending' });
    expect(store().children[0]).toMatchObject({ photoUri: 'new.jpg', photoBlob: null });
    expect(photos.deletePhoto).toHaveBeenCalledWith('old.jpg');
  });

  it('keeps the photo when other fields change', async () => {
    const child = await store().addChild({ name: 'Ada', birthDate: '2026-05-01', photoUri: 'a.jpg' });
    db.update(schema.childrenTable).set({ photoBlob: BLOB }).run();
    await store().updateChild(child.id, { name: 'Ada Lovelace', photoUri: 'a.jpg' });
    expect(childRow(child.id)).toMatchObject({ name: 'Ada Lovelace', photoBlob: BLOB });
    expect(photos.deletePhoto).not.toHaveBeenCalled();
  });
});

describe('deleteChild', () => {
  it('scrubs the child and its entries into tombstones, and removes its reminders and photos', async () => {
    const child = await store().addChild({ name: 'Ada', birthDate: '2026-05-01', birthTime: '04:30', sex: 'female', photoUri: 'ada.jpg', importRef: 'bb:1' });
    const other = await store().addChild({ name: 'Bo', birthDate: '2027-01-01' });
    seedLog(child.id, { type: 'note', text: 'first smile', photoUri: 'smile.jpg' }, { importRef: 'bb:note:1' });
    seedLog(child.id, { type: 'feed', method: 'bottle', amountMl: 90 });
    const kept = seedLog(other.id, { type: 'diaper', condition: 'wet' });
    const reminder = { childId: child.id, kind: 'feed', label: 'Feed', updatedAt: 0 } as const;
    db.insert(schema.remindersTable).values([{ id: 'r1', ...reminder }, { id: 'r2', ...reminder, childId: other.id }]).run();

    await store().deleteChild(child.id);

    expect(childRow(child.id)).toMatchObject({
      name: '', birthDate: '', birthTime: null, sex: null, photoUri: null, importRef: null, isDeleted: true, syncStatus: 'pending', updatedAt: NOW,
    });
    const tombstones = logRows().filter((r) => r.childId === child.id);
    expect(tombstones.map((r) => [r.payload, r.isDeleted, r.importRef, r.syncStatus])).toEqual([
      [{ type: 'note' }, true, null, 'pending'],
      [{ type: 'feed' }, true, null, 'pending'],
    ]);
    expect(logRows().find((r) => r.id === kept.id)).toMatchObject({ isDeleted: false, payload: kept.payload });
    expect(db.select().from(schema.remindersTable).all().map((r) => r.id)).toEqual(['r2']);
    expect(photos.deletePhoto.mock.calls).toEqual([['ada.jpg'], ['smile.jpg']]);
    expect(store().children.map((c) => c.id)).toEqual([other.id]);
  });
});

describe('counts', () => {
  it('counts the live entries per type and finds the first one', async () => {
    seedLog('c', { type: 'diaper', condition: 'wet' }, { startedAt: 3000 });
    seedLog('c', { type: 'diaper', condition: 'dirty' }, { startedAt: 2000 });
    seedLog('c', { type: 'sleep' }, { startedAt: 5000 });
    seedLog('c', { type: 'sleep' }, { startedAt: 1000, isDeleted: true });
    seedLog('other', { type: 'sleep' }, { startedAt: 500 });
    expect(await countChildLogs('c')).toEqual({ diaper: 2, sleep: 1 });
    expect(await childSummary('c')).toEqual({ total: 3, firstAt: 2000 });
    expect(await childSummary('nobody')).toEqual({ total: 0, firstAt: null });
  });
});
