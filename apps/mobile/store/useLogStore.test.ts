import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, type LogEntry } from '@subby/shared';
import { clearDb } from '../test/memoryDb';

vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
const photos = vi.hoisted(() => ({ deletePhoto: vi.fn() }));
vi.mock('../features/photos', () => photos);

const { db, schema } = await import('../db/client');
const { useLogStore } = await import('./useLogStore');

const CHILD = 'child-1';
const OTHER = 'child-2';
const NOW = new Date('2026-11-20T12:00:00+01:00').getTime();

const store = () => useLogStore.getState();
const row = (id: string) => db.select().from(schema.logsTable).all().find((r) => r.id === id);

/** An entry written straight to the database (as sync or an import would), not through the store. */
function seed(entry: Partial<LogEntry> & Pick<LogEntry, 'payload' | 'startedAt'>): LogEntry {
  const full: LogEntry = {
    id: `seed-${Math.random().toString(36).slice(2)}`,
    childId: CHILD,
    logType: entry.payload.type,
    endedAt: null,
    updatedAt: 0,
    isDeleted: false,
    syncStatus: 'synced',
    importRef: null,
    createdBy: null,
    ...entry,
  };
  db.insert(schema.logsTable).values(full).run();
  return full;
}

beforeEach(async () => {
  clearDb(db as never);
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  photos.deletePhoto.mockClear();
  useLogStore.setState({ activeChildId: null, logs: [], loadedSince: 0, revision: 0, writeRevision: 0 });
  await store().loadLogs(CHILD);
});

describe('addLog', () => {
  it('ends a timed entry at its start (an instant bottle) and leaves other types without an end', async () => {
    const bottle = await store().addLog({ type: 'feed', method: 'bottle', amountMl: 120 });
    const diaper = await store().addLog({ type: 'diaper', condition: 'wet' });
    expect(bottle.endedAt).toBe(NOW);
    expect(diaper.endedAt).toBeNull();
    expect(row(bottle.id)).toMatchObject({ endedAt: NOW, syncStatus: 'pending', childId: CHILD });
    expect(row(diaper.id)?.endedAt).toBeNull();
  });

  it('keeps the loaded entries newest first and bumps the revision', async () => {
    const later = await store().addLog({ type: 'diaper', condition: 'wet' }, { startedAt: NOW - 1000 });
    const earlier = await store().addLog({ type: 'diaper', condition: 'dirty' }, { startedAt: NOW - 5000 });
    const newest = await store().addLog({ type: 'diaper', condition: 'both' });
    expect(store().logs.map((l) => l.id)).toEqual([newest.id, later.id, earlier.id]);
    expect(store().revision).toBe(4); // loadLogs + three adds
    expect(store().writeRevision).toBe(3); // the adds only: reloading is nothing to sync
  });

  it('needs an active child', async () => {
    store().unload();
    await expect(store().addLog({ type: 'diaper', condition: 'wet' })).rejects.toThrow('No active child');
  });
});

describe('timers', () => {
  it('starts a running entry and stops it at the current time', async () => {
    const sleep = await store().startTimer({ type: 'sleep' }, NOW - 3600_000);
    expect(sleep.endedAt).toBeNull();
    vi.setSystemTime(NOW + 60_000);
    await store().stopTimer(sleep.id);
    expect(row(sleep.id)?.endedAt).toBe(NOW + 60_000);
    expect(store().logs[0]).toMatchObject({ id: sleep.id, endedAt: NOW + 60_000 });
  });

  it('folds the running breast side into its total when a feed stops', async () => {
    const feed = await store().startTimer({ type: 'feed', method: 'breast', timerSide: 'left', timerSideSince: NOW, rightSeconds: 30 });
    vi.setSystemTime(NOW + 90_000);
    await store().stopTimer(feed.id);
    expect(row(feed.id)?.payload).toEqual({ type: 'feed', method: 'breast', leftSeconds: 90, rightSeconds: 30, lastSide: 'left' });
  });

  it('stops a feed that is not loaded (another child) from the database', async () => {
    const feed = seed({ childId: OTHER, startedAt: NOW, payload: { type: 'feed', method: 'breast', timerSide: 'right', timerSideSince: NOW } });
    vi.setSystemTime(NOW + 10_000);
    await store().stopTimer(feed.id);
    expect(row(feed.id)).toMatchObject({ endedAt: NOW + 10_000, payload: { rightSeconds: 10, lastSide: 'right' } });
    // Another child's entry doesn't join this child's list.
    expect(store().logs.find((l) => l.id === feed.id)).toBeUndefined();
  });
});

describe('loading', () => {
  it('loads the last 30 days and running timers of any age, and pages older entries in', async () => {
    const recent = seed({ startedAt: NOW - 2 * DAY_MS, payload: { type: 'diaper', condition: 'wet' } });
    const old = seed({ startedAt: NOW - 40 * DAY_MS, payload: { type: 'diaper', condition: 'wet' } });
    const forgotten = seed({ startedAt: NOW - 50 * DAY_MS, payload: { type: 'sleep' } });
    seed({ childId: OTHER, startedAt: NOW, payload: { type: 'diaper', condition: 'wet' } });
    seed({ startedAt: NOW, isDeleted: true, payload: { type: 'diaper' } as never });

    await store().loadLogs(CHILD);
    expect(store().logs.map((l) => l.id)).toEqual([recent.id, forgotten.id]);

    await store().loadOlder();
    expect(store().logs.map((l) => l.id)).toEqual([recent.id, old.id, forgotten.id]);
    expect(store().loadedSince).toBe(NOW - 60 * DAY_MS);
  });

  it("drops a slow read for a child that's no longer active", async () => {
    seed({ startedAt: NOW, payload: { type: 'diaper', condition: 'wet' } });
    const first = store().loadLogs(CHILD);
    useLogStore.setState({ activeChildId: OTHER });
    await first;
    expect(store().logs).toEqual([]);
  });
});

describe('updateLog', () => {
  it('edits an entry outside the loaded window without pulling it in', async () => {
    const old = seed({ startedAt: NOW - 40 * DAY_MS, payload: { type: 'diaper', condition: 'wet' } });
    await store().updateLog(old.id, { payload: { condition: 'dirty' } as never });
    expect(row(old.id)).toMatchObject({ payload: { type: 'diaper', condition: 'dirty' }, syncStatus: 'pending', updatedAt: NOW });
    expect(store().logs).toEqual([]);
  });

  it('moves an entry out of the window when its start moves back, and into it when it moves forward', async () => {
    const entry = await store().addLog({ type: 'diaper', condition: 'wet' });
    await store().updateLog(entry.id, { startedAt: NOW - 40 * DAY_MS });
    expect(store().logs).toEqual([]);
    await store().updateLog(entry.id, { startedAt: NOW - DAY_MS });
    expect(store().logs.map((l) => l.id)).toEqual([entry.id]);
  });

  it('drops the synced photo and deletes the old file when a note gets a new photo', async () => {
    const note = await store().addLog({ type: 'note', text: 'hi', photoUri: 'a.jpg', photoBlob: { id: '0190e2c8-0000-7000-8000-000000000000', key: 'k' } });
    await store().updateLog(note.id, { payload: { photoUri: 'b.jpg' } });
    expect(row(note.id)?.payload).toEqual({ type: 'note', text: 'hi', photoUri: 'b.jpg' });
    expect(photos.deletePhoto).toHaveBeenCalledWith('a.jpg');
  });

  it('keeps the photo when only the text changes', async () => {
    const blob = { id: '0190e2c8-0000-7000-8000-000000000000', key: 'k' };
    const note = await store().addLog({ type: 'note', text: 'hi', photoUri: 'a.jpg', photoBlob: blob });
    await store().updateLog(note.id, { payload: { text: 'hello' } });
    expect(row(note.id)?.payload).toEqual({ type: 'note', text: 'hello', photoUri: 'a.jpg', photoBlob: blob });
    expect(photos.deletePhoto).not.toHaveBeenCalled();
  });

  it('does nothing for an unknown or deleted entry', async () => {
    const entry = await store().addLog({ type: 'diaper', condition: 'wet' });
    await store().softDeleteLog(entry.id);
    const revision = store().revision;
    await store().updateLog(entry.id, { payload: { condition: 'dirty' } as never });
    await store().updateLog('nope', { startedAt: 1 });
    expect(store().revision).toBe(revision);
    expect(row(entry.id)?.payload).toEqual({ type: 'diaper' });
  });
});

describe('deleting', () => {
  it('leaves a tombstone with only the id and type', async () => {
    const note = await store().addLog({ type: 'note', text: 'private', photoUri: 'p.jpg' });
    await store().softDeleteLog(note.id);
    expect(row(note.id)).toMatchObject({ isDeleted: true, payload: { type: 'note' }, syncStatus: 'pending' });
    expect(store().logs).toEqual([]);
    expect(photos.deletePhoto).toHaveBeenCalledWith('p.jpg');
    expect(await store().getLog(note.id)).toBeUndefined();
  });

  it('deletes several entries in one write', async () => {
    const a = await store().addLog({ type: 'sleep' }, { startedAt: NOW - 7200_000, endedAt: NOW - 3600_000 });
    const b = await store().addLog({ type: 'sleep' }, { startedAt: NOW - 3600_000, endedAt: NOW });
    const revision = store().revision;
    await store().deleteLogs([a.id, b.id]);
    expect(store().revision).toBe(revision + 1);
    expect([row(a.id)?.isDeleted, row(b.id)?.isDeleted]).toEqual([true, true]);
  });
});

describe('writeLogs', () => {
  it('adds, edits and deletes together', async () => {
    const keep = await store().addLog({ type: 'sleep' }, { startedAt: NOW - 7200_000, endedAt: NOW - 3600_000 });
    const drop = await store().addLog({ type: 'sleep' }, { startedAt: NOW - 3600_000, endedAt: NOW });
    await store().writeLogs({
      add: [{ payload: { type: 'sleep' }, startedAt: NOW - 1800_000, endedAt: NOW }],
      update: [{ id: keep.id, patch: { endedAt: NOW - 1800_000 } }],
      remove: [drop.id],
    });
    const live = db.select().from(schema.logsTable).all().filter((r) => !r.isDeleted);
    expect(live.map((r) => [r.startedAt, r.endedAt]).sort()).toEqual([
      [NOW - 7200_000, NOW - 1800_000],
      [NOW - 1800_000, NOW],
    ]);
    expect(store().logs.map((l) => l.startedAt)).toEqual([NOW - 1800_000, NOW - 7200_000]);
  });

  it('writes nothing when one write fails', async () => {
    const entry = await store().addLog({ type: 'diaper', condition: 'wet' });
    const revision = store().revision;
    await expect(
      store().writeLogs({
        update: [{ id: entry.id, patch: { payload: { condition: 'dirty' } as never } }],
        // NOT NULL started_at: the insert fails inside the transaction.
        add: [{ payload: { type: 'diaper', condition: 'wet' }, startedAt: null as never, endedAt: null }],
      }),
    ).rejects.toThrow();
    expect(row(entry.id)?.payload).toEqual({ type: 'diaper', condition: 'wet' });
    expect(store().revision).toBe(revision);
    // A failed write doesn't block the next one.
    await store().updateLog(entry.id, { payload: { condition: 'both' } as never });
    expect(row(entry.id)?.payload).toMatchObject({ condition: 'both' });
  });

  // Not awaited in between: the edit (DiaperSheet's color) and the Undo are tapped close together. Each write reads
  // the entry first, so without running them one after another the edit would bring the deleted entry back.
  it.each([
    ['edit, then Undo', ['edit', 'undo']],
    ['Undo, then edit', ['undo', 'edit']],
  ] as const)('runs one write after another (%s): the Undo stays deleted', async (_, order) => {
    const entry = await store().addLog({ type: 'diaper', condition: 'wet' });
    const writes = { edit: () => store().updateLog(entry.id, { payload: { color: 'yellow' } as never }), undo: () => store().softDeleteLog(entry.id) };
    await Promise.all(order.map((w) => writes[w]()));
    expect(row(entry.id)).toMatchObject({ isDeleted: true, payload: { type: 'diaper' } });
    expect(store().logs).toEqual([]);
  });
});
