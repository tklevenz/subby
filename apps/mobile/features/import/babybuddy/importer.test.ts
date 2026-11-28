import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BBEndpoint, ImportUnits } from '@subby/shared';
import { clearDb } from '../../../test/memoryDb';
import type { BBClient } from './client';

vi.mock('../../../db/client', async () => (await import('../../../test/memoryDb')).memoryDb());

const { db, schema } = await import('../../../db/client');
const { previewImport, runImport } = await import('./importer');

const UNITS: ImportUnits = { volume: 'ml', weight: 'kg', length: 'cm', temperature: 'c' } as ImportUnits;
type Records = Partial<Record<BBEndpoint, object[]>>;

/** A Baby Buddy server with these records, served in pages of `pageSize`. */
function fakeClient(records: Records, pageSize = 2): BBClient {
  return {
    host: 'bb.example',
    profile: async () => ({}),
    children: async () => [{ id: 1, first_name: 'Ada', last_name: 'L', birth_date: '2026-05-01', slug: 'ada' }],
    count: async (e: BBEndpoint) => records[e]?.length ?? 0,
    sample: async (e: BBEndpoint) => records[e] ?? [],
    async *pages(e: BBEndpoint) {
      const all = records[e] ?? [];
      for (let i = 0; i < all.length; i += pageSize) yield { count: all.length, next: null, results: all.slice(i, i + pageSize) };
    },
  } as unknown as BBClient;
}

const counts = (records: Records) =>
  Object.fromEntries(Object.entries(records).map(([e, r]) => [e, r.length])) as Record<BBEndpoint, number>;

const change = (id: number, child: number | null, time = '2026-11-01T10:00:00Z') => ({ id, child, time, wet: true, solid: false, color: '', amount: null });
const sleep = (id: number, child: number | null) => ({ id, child, start: '2026-11-01T20:00:00Z', end: '2026-11-02T06:00:00Z' });

const run = (client: BBClient, records: Records, childMap = new Map<number, string | null>([[1, 'ada']]), isCancelled = () => false) =>
  runImport({ client, units: UNITS, counts: counts(records), childMap, fallbackChildId: 'fallback', onProgress: vi.fn(), isCancelled });

beforeEach(() => clearDb(db as never));

describe('runImport', () => {
  it("maps each record to its child (or the fallback), and leaves out the children not imported", async () => {
    const records = { changes: [change(1, 1), change(2, 2), change(3, null)], sleep: [sleep(4, 1)] };
    const result = await run(fakeClient(records), records, new Map([[1, 'ada'], [2, null]]));
    expect(result).toEqual({ imported: 3, skipped: 0, excluded: 1, failed: [], cancelled: false });
    const rows = db.select().from(schema.logsTable).all();
    expect(rows.map((r) => [r.importRef, r.childId, r.logType, r.syncStatus]).sort()).toEqual([
      ['babybuddy:bb.example:changes:1', 'ada', 'diaper', 'pending'],
      ['babybuddy:bb.example:changes:3', 'fallback', 'diaper', 'pending'],
      ['babybuddy:bb.example:sleep:4', 'ada', 'sleep', 'pending'],
    ]);
    // Timed entries always end.
    expect(rows.find((r) => r.logType === 'sleep')?.endedAt).toBe(Date.parse('2026-11-02T06:00:00Z'));
  });

  it('skips what an earlier import added and never overwrites local edits', async () => {
    const records = { changes: [change(1, 1)] };
    await run(fakeClient(records), records);
    db.update(schema.logsTable).set({ payload: { type: 'diaper', condition: 'dirty' } }).run();

    const more = { changes: [change(1, 1), change(2, 1)] };
    expect(await run(fakeClient(more), more)).toMatchObject({ imported: 1, skipped: 1 });
    const edited = db.select().from(schema.logsTable).all().find((r) => r.importRef?.endsWith(':1'));
    expect(edited?.payload).toMatchObject({ condition: 'dirty' });
  });

  it('reports records that cannot be read and imports the rest', async () => {
    const records = { changes: [change(1, 1), change(2, 1, 'not a time')] };
    const result = await run(fakeClient(records), records);
    expect(result.imported).toBe(1);
    expect(result.failed).toEqual([{ ref: 'babybuddy:bb.example:changes:2', reason: 'Error: Invalid date-time "not a time"' }]);
  });

  it('stops between pages when cancelled, keeping the pages already written', async () => {
    const records = { changes: [change(1, 1), change(2, 1), change(3, 1)] };
    let pages = 0;
    const onProgress = vi.fn(() => pages++);
    const result = await runImport({
      client: fakeClient(records), units: UNITS, counts: counts(records), childMap: new Map([[1, 'ada']]), fallbackChildId: 'f',
      onProgress, isCancelled: () => pages >= 2, // the start and the first page reported
    });
    expect(result).toMatchObject({ imported: 2, cancelled: true });
    expect(onProgress.mock.calls).toEqual([[{ endpoint: 'changes', done: 0, total: 3 }], [{ endpoint: 'changes', done: 2, total: 3 }]]);
  });
});

describe('previewImport', () => {
  it('counts every endpoint, lists the children and shows sample values', async () => {
    const records: Records = {
      feedings: [{ id: 1, child: 1, amount: 4, start: '', end: '', type: 'formula', method: 'bottle' }],
      changes: [change(1, 1)],
      weight: [{ id: 1, child: 1, date: '2026-11-01', weight: 7.5 }],
    };
    const preview = await previewImport(fakeClient(records), 'metric');
    expect(preview.children.map((c) => c.first_name)).toEqual(['Ada']);
    expect(preview.counts).toMatchObject({ feedings: 1, changes: 1, weight: 1, sleep: 0, notes: 0 });
    expect(preview.examples).toMatchObject({ volume: 4, weight: 7.5 });
    expect(preview.units).toMatchObject({ volume: expect.any(String), weight: expect.any(String) });
  });
});
