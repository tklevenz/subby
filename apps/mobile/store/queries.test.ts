import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEntry, LogPayload } from '@subby/shared';
import { clearDb } from '../test/memoryDb';

vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
vi.mock('./useLogStore', () => ({ useLogStore: () => null }));

const { db, schema } = await import('../db/client');
const { fetchLogs, HAS_FOODS } = await import('./queries');

const CHILD = 'c';
let n = 0;
function seed(payload: LogPayload, startedAt: number, endedAt: number | null, extra: Partial<LogEntry> = {}) {
  const id = `log-${++n}`;
  db.insert(schema.logsTable).values({
    id, childId: CHILD, logType: payload.type, startedAt, endedAt, updatedAt: 0, isDeleted: false, syncStatus: 'synced',
    importRef: null, createdBy: null, payload, ...extra,
  }).run();
  return id;
}

beforeEach(() => clearDb(db as never));

describe('fetchLogs', () => {
  it("reads a child's live entries, oldest first", async () => {
    const b = seed({ type: 'diaper', condition: 'wet' }, 200, null);
    const a = seed({ type: 'diaper', condition: 'wet' }, 100, null);
    seed({ type: 'diaper', condition: 'wet' }, 150, null, { isDeleted: true });
    seed({ type: 'diaper', condition: 'wet' }, 150, null, { childId: 'other' });
    expect((await fetchLogs(CHILD)).map((l) => l.id)).toEqual([a, b]);
  });

  it('takes the entries that overlap [from, to): started in it, ending in it, or still running', async () => {
    const before = seed({ type: 'sleep' }, 0, 50);
    const endsInside = seed({ type: 'sleep' }, 50, 120);
    const inside = seed({ type: 'diaper', condition: 'wet' }, 150, null);
    const running = seed({ type: 'sleep' }, 10, null);
    // Not a timer: a diaper's endedAt is always null, and it's before the range.
    const oldDiaper = seed({ type: 'diaper', condition: 'wet' }, 20, null);
    const after = seed({ type: 'sleep' }, 200, 260);
    const ids = (await fetchLogs(CHILD, { from: 100, to: 200 })).map((l) => l.id);
    expect(ids).toEqual([running, endsInside, inside]);
    expect(ids).not.toContain(before);
    expect(ids).not.toContain(oldDiaper);
    expect(ids).not.toContain(after);
  });

  it('filters by type and by an extra condition', async () => {
    const solids = seed({ type: 'feed', method: 'solids', foods: ['carrot'] }, 100, 100);
    seed({ type: 'feed', method: 'bottle', amountMl: 90 }, 110, 110);
    seed({ type: 'sleep' }, 120, 130);
    expect((await fetchLogs(CHILD, { types: ['feed'] })).map((l) => l.payload.type)).toEqual(['feed', 'feed']);
    expect((await fetchLogs(CHILD, { types: ['feed'], where: HAS_FOODS })).map((l) => l.id)).toEqual([solids]);
  });
});
