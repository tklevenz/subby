import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readBackup } from '../domain/backup';
import { isSleepEntry, type SleepEntry } from '../domain/nights';
import { predictNextSleep } from '../domain/prediction';
import { isNap } from '../domain/stats';
import type { LogEntry } from '../schemas/log.schema';

// Replays the sleep prediction over a real history: at every wake-up, what would it have predicted, and when did the
// next sleep start? Skipped without a backup; the data never goes in the repo.
//
//   SUBBY_REPLAY=~/Downloads/subby-backup.zip [SUBBY_REPLAY_BEFORE=2026-10-20] pnpm --filter @subby/shared exec vitest run prediction.replay --silent=false
//
// SUBBY_REPLAY_BEFORE: the day the family started seeing Subby's predictions. Sleeps after it may have waited for the
// predicted window, which flatters the current code, so they're reported apart. The child with the most sleeps is
// replayed (SUBBY_REPLAY_CHILD: its id, for another).

const file = process.env.SUBBY_REPLAY?.replace(/^~/, process.env.HOME ?? '~');
const MIN = 60_000;
const H = 60 * MIN;

type Score = { naps: number[]; bedtimes: number[]; kindRight: number; predicted: number };
/** When the prediction is asked: just after the wake-up, or half an hour before the next sleep (by then a nap window may have passed). */
type When = 'wake' | 'late';

function replay(sleeps: SleepEntry[], child: { birthDate: string }, keep: (wake: number) => boolean, when: When): Score {
  const score: Score = { naps: [], bedtimes: [], kindRight: 0, predicted: 0 };
  let from = 0;
  for (let i = 0; i + 1 < sleeps.length; i++) {
    const wake = sleeps[i].endedAt!;
    if (!keep(wake)) continue;
    // The next sleep after this wake-up (sleeps are sorted by start; a later one may have ended earlier).
    let j = i + 1;
    while (j < sleeps.length && sleeps[j].startedAt < wake) j++;
    const next = sleeps[j];
    // Over 10 h awake: the next sleep went unlogged.
    if (!next || next.startedAt - wake > 10 * H) continue;
    const now = when === 'wake' ? wake + MIN : Math.max(wake + MIN, next.startedAt - 30 * MIN);
    while (sleeps[from].endedAt! < wake - 9 * 24 * H) from++;
    const history = sleeps.slice(from, j).filter((l) => l.endedAt! <= wake);
    const p = predictNextSleep(history, child, now);
    if (!p || p.wakeAt !== wake || p.kind === 'sleep') continue;
    score.predicted++;
    if (isNap(next) !== (p.kind === 'nap')) continue;
    score.kindRight++;
    (p.kind === 'nap' ? score.naps : score.bedtimes).push((next.startedAt - (p.earliest + p.latest) / 2) / MIN);
  }
  return score;
}

const summary = (errors: number[]) => {
  if (!errors.length) return { n: 0, 'miss (min)': '–', 'within ±30': '–' };
  const abs = errors.map(Math.abs);
  return {
    n: errors.length,
    'miss (min)': Math.round((abs.reduce((a, b) => a + b, 0) / errors.length) * 10) / 10,
    'within ±30': `${Math.round((abs.filter((e) => e <= 30).length / errors.length) * 1000) / 10} %`,
  };
};

describe.skipIf(!file)('prediction replay', () => {
  it('reports how far off the predictions were', () => {
    const { backup } = readBackup(new Uint8Array(readFileSync(file!)));
    const logs = backup.logs.map((l) => ({ ...l, isDeleted: false, syncStatus: 'synced' }) as LogEntry);
    const count = new Map<string, number>();
    for (const l of logs) if (l.payload.type === 'sleep') count.set(l.childId, (count.get(l.childId) ?? 0) + 1);
    const childId = process.env.SUBBY_REPLAY_CHILD ?? [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
    const child = backup.children.find((c) => c.id === childId);
    expect(child, 'no child with sleeps in the backup').toBeDefined();
    const sleeps = logs
      .filter((l): l is SleepEntry => l.childId === childId && isSleepEntry(l) && l.endedAt !== null)
      .sort((a, b) => a.startedAt - b.startedAt);
    const cut = process.env.SUBBY_REPLAY_BEFORE ? new Date(`${process.env.SUBBY_REPLAY_BEFORE}T00:00`).getTime() : Infinity;
    // A quarter of the naps dropped (seeded), as if they went unlogged.
    let seed = 42;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const dropped = sleeps.filter((s) => !isNap(s) || random() > 0.25);

    const end = Math.min(cut, sleeps.at(-1)?.endedAt ?? 0);
    const sets: [string, Score][] = (['wake', 'late'] as const).flatMap((when) => {
      const label = (name: string) => `${name}${when === 'late' ? ', 30 min before' : ''}`;
      return [
        [label('before'), replay(sleeps, child!, (t) => t < cut, when)],
        [label('last 12 months before'), replay(sleeps, child!, (t) => t < cut && t >= end - 365 * 24 * H, when)],
        [label('before, 25 % of naps dropped'), replay(dropped, child!, (t) => t < cut, when)],
        ...(cut < Infinity ? [[label('since (may follow the predictions)'), replay(sleeps, child!, (t) => t >= cut, when)] as [string, Score]] : []),
      ] as [string, Score][];
    });
    const rows = sets.flatMap(([name, s]) => [
      { set: name, kind: 'nap', ...summary(s.naps) },
      { set: name, kind: 'bedtime', ...summary(s.bedtimes) },
      { set: name, kind: 'nap or bedtime right', n: s.predicted, 'miss (min)': '–', 'within ±30': s.predicted ? `${Math.round((s.kindRight / s.predicted) * 1000) / 10} %` : '–' },
    ]);
    console.table(rows);
    expect(sets[0][1].predicted).toBeGreaterThan(0);
  });
});
