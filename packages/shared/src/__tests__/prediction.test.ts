import { describe, expect, it } from 'vitest';
import { ageNorms, isNightWaking, predictNextSleep, sleepHabits, suggestedSchedule, wakeWindows } from '../domain/prediction';
import { addDays } from '../domain/stats';
import { entry } from './fixtures';

const MIN = 60_000;
const today = new Date(2026, 9, 20).getTime();
const at = (day: number, h: number, m = 0) => addDays(today, day) + (h * 60 + m) * MIN;
// About 8 months old.
const child = { birthDate: '2026-02-15' };

/** A regular 2-nap day: wake 07:00, naps 09:30–10:30 and 13:30–15:00, bed 19:30. */
function week(days: number) {
  const logs = [];
  for (let d = -days; d < 0; d++) {
    logs.push(entry({ type: 'sleep', nap: false }, at(d - 1, 19, 30), at(d, 7)));
    logs.push(entry({ type: 'sleep', nap: true }, at(d, 9, 30), at(d, 10, 30)));
    logs.push(entry({ type: 'sleep', nap: true }, at(d, 13, 30), at(d, 15)));
  }
  logs.push(entry({ type: 'sleep', nap: false }, at(-1, 19, 30), at(0, 7)));
  return logs;
}

describe('deleted entries', () => {
  it("don't count: a discarded running sleep isn't still going", () => {
    const discarded = { ...entry({ type: 'sleep', nap: true }, at(0, 9), null), isDeleted: true, payload: { type: 'sleep' as const } };
    expect(predictNextSleep([...week(7), discarded], child, at(0, 8))).toEqual(predictNextSleep(week(7), child, at(0, 8)));
    expect(predictNextSleep([...week(7), discarded], child, at(0, 8))).not.toBeNull();
  });
});

describe('a night that was not logged', () => {
  // Yesterday's naps, then no night, then this morning's first nap.
  const logs = () => [
    ...week(7).slice(0, -1),
    entry({ type: 'sleep', nap: true }, at(0, 9, 30), at(0, 10, 30)),
  ];

  it("doesn't count yesterday's naps as today's", () => {
    const p = predictNextSleep(logs(), child, at(0, 11))!;
    expect(p.kind).toBe('nap');
    expect(p.napIndex).toBe(1);
  });

  it('starts the wake-window count again', () => {
    const windows = wakeWindows(logs(), at(0, 0));
    expect(windows).toEqual([]); // the gap over 10 h is skipped, and today has no second window yet
    const later = [...logs(), entry({ type: 'sleep', nap: true }, at(0, 13, 30), at(0, 15))];
    expect(wakeWindows(later, at(0, 0)).map((w) => w.index)).toEqual([1]);
  });
});

describe('sleep habits', () => {
  it('measures wake windows by nap index', () => {
    const w = wakeWindows(week(7), at(-7, 0));
    expect(w.filter((x) => x.index === 0 && !x.beforeNight).every((x) => x.minutes === 150)).toBe(true);
    expect(w.filter((x) => x.beforeNight).every((x) => x.minutes === 270)).toBe(true);
  });

  it('summarizes the last 7 days', () => {
    const h = sleepHabits(week(7), at(0, 8));
    expect(h.napWindows.get(0)).toBe(150);
    expect(h.napWindows.get(1)).toBe(180);
    expect(h.bedtimeWindow).toBe(270);
    expect(h.bedtimeClock).toBe(19.5 * 60);
    expect(h.wakeClock).toBe(7 * 60);
    expect(h.napLengths.get(1)).toBe(90);
    expect(h.napLength).toBe(75);
    expect(h.napsPerDay).toBe(2);
  });
});

describe('predictNextSleep', () => {
  it('blends the personal window with the age norm', () => {
    const p = predictNextSleep(week(7), child, at(0, 8))!;
    const norms = ageNorms(8);
    const center = 150 * 0.7 + ((norms.wakeMin + norms.wakeMax) / 2) * 0.3;
    expect(p).toMatchObject({ kind: 'nap', basis: 'personal', napIndex: 0, napMinutes: 60 });
    expect(p.earliest).toBe(at(0, 7) + (center - 30) * MIN);
  });

  it('predicts bedtime after the usual number of naps', () => {
    const logs = [
      ...week(7),
      entry({ type: 'sleep', nap: true }, at(0, 9, 30), at(0, 10, 30)),
      entry({ type: 'sleep', nap: true }, at(0, 13, 30), at(0, 15)),
    ];
    const p = predictNextSleep(logs, child, at(0, 16))!;
    expect(p).toMatchObject({ kind: 'bedtime', earliest: at(0, 19), latest: at(0, 20) });
  });

  it('moves on to bedtime once the nap window has passed', () => {
    const p = predictNextSleep(week(7), child, at(0, 16))!;
    expect(p.kind).toBe('bedtime');
  });

  it('learns that naps are not taken (or not logged)', () => {
    const nightsOnly = week(7).filter((l) => l.payload.type === 'sleep' && l.payload.nap === false);
    expect(sleepHabits(nightsOnly, at(0, 8)).napsPerDay).toBe(0);
    expect(predictNextSleep(nightsOnly, child, at(0, 8))).toMatchObject({ kind: 'bedtime', earliest: at(0, 19) });
  });

  it('keeps a nap that only some days have', () => {
    // A nap on 2 of the 6 complete days (≥ 30 %; the median is 0): still part of the day, so the morning predicts it.
    const napDays = [at(-6, 9, 30), at(-3, 9, 30)];
    const some = week(7).filter((l) => l.payload.type === 'sleep' && (l.payload.nap === false || napDays.includes(l.startedAt)));
    expect(sleepHabits(some, at(0, 8)).napsPerDay).toBe(1);
    expect(predictNextSleep(some, child, at(0, 8))).toMatchObject({ kind: 'nap', napIndex: 0 });
  });

  it('falls back to age norms without history', () => {
    const p = predictNextSleep([entry({ type: 'sleep', nap: false }, at(-1, 20), at(0, 7))], child, at(0, 8))!;
    const n = ageNorms(8);
    expect(p).toMatchObject({ kind: 'nap', basis: 'age', earliest: at(0, 7) + n.wakeMin * MIN, latest: at(0, 7) + n.wakeMax * MIN });
  });

  it('is null while asleep, after a night waking, or without a recent wake-up', () => {
    expect(predictNextSleep([...week(7), entry({ type: 'sleep', nap: true }, at(0, 9), null)], child, at(0, 10))).toBeNull();
    expect(predictNextSleep([entry({ type: 'sleep', nap: false }, at(-1, 20), at(0, 2))], child, at(0, 2, 10))).toBeNull();
    expect(predictNextSleep(week(7), child, at(0, 22))).toBeNull();
    expect(predictNextSleep(week(7), child, at(1, 7))).toBeNull();
  });

  it('still predicts bedtime over 12 h after the wake-up, until bedtime has passed', () => {
    // Up at 07:00, no nap logged: at 19:10 bedtime (19:30) is still ahead.
    expect(predictNextSleep(week(7), child, at(0, 19, 10))).toMatchObject({ kind: 'bedtime', earliest: at(0, 19), latest: at(0, 20) });
    // A toddler up at 06:30 with a 20:30 bedtime and the day's nap skipped.
    const toddler = { birthDate: '2024-06-01' };
    const days = [];
    for (let d = -7; d < 0; d++) {
      days.push(entry({ type: 'sleep', nap: false }, at(d - 1, 20, 30), at(d, 6, 30)));
      days.push(entry({ type: 'sleep', nap: true }, at(d, 12, 45), at(d, 14)));
    }
    days.push(entry({ type: 'sleep', nap: false }, at(-1, 20, 30), at(0, 6, 30)));
    expect(predictNextSleep(days, toddler, at(0, 18, 37))).toMatchObject({ kind: 'bedtime', earliest: at(0, 20), latest: at(0, 21) });
    expect(predictNextSleep(days, toddler, at(0, 22, 45))).toBeNull();
  });
});

describe('suggestedSchedule', () => {
  it('lays out the day from the habits', () => {
    const { items, basis } = suggestedSchedule(week(7), child, at(0, 8));
    expect(basis).toBe('personal');
    expect(items.map((i) => i.kind)).toEqual(['wake', 'nap', 'nap', 'bedtime']);
    expect(items[0]).toEqual({ kind: 'wake', at: at(0, 7), logged: true });
    expect(items[3]).toEqual({ kind: 'bedtime', at: at(0, 19, 30) });
  });

  it("uses today's logged naps and predicts the rest from the last one", () => {
    // Nap 1 ran late and short: 11:00–11:30, instead of 09:30–10:30.
    const logs = [...week(7), entry({ type: 'sleep', nap: true }, at(0, 11), at(0, 11, 30))];
    const { items } = suggestedSchedule(logs, child, at(0, 12));
    expect(items[1]).toEqual({ kind: 'nap', start: at(0, 11), end: at(0, 11, 30), index: 0, logged: true });
    // Nap 2's usual window (180 min) blended with the age norm (157.5 min): 173.25 min after 11:30.
    expect(items[2]).toMatchObject({ kind: 'nap', index: 1, start: at(0, 11, 30) + 173.25 * MIN });
    expect(items[2]).not.toHaveProperty('logged');
    // Nap 2 is only planned: bedtime stays the usual one until the day's last nap is logged, as on Home.
    expect(items.at(-1)).toEqual({ kind: 'bedtime', at: at(0, 19, 30) });
  });

  it('shows a running nap until its usual length, and a started night as bedtime', () => {
    const running = [...week(7), entry({ type: 'sleep', nap: true }, at(0, 9, 30), null)];
    expect(suggestedSchedule(running, child, at(0, 9, 45)).items[1]).toEqual({
      kind: 'nap', start: at(0, 9, 30), end: at(0, 10, 30), index: 0, logged: true, running: true,
    });
    const night = [...week(7), entry({ type: 'sleep', nap: true }, at(0, 9, 30), at(0, 10, 30)), entry({ type: 'sleep', nap: false }, at(0, 18, 45), null)];
    const { items } = suggestedSchedule(night, child, at(0, 19));
    expect(items.map((i) => i.kind)).toEqual(['wake', 'nap', 'bedtime']);
    expect(items[2]).toEqual({ kind: 'bedtime', at: at(0, 18, 45), logged: true });
  });

  it("doesn't take the morning's night, back asleep past the usual wake-up, for tonight's bedtime", () => {
    // Asleep 19:30–05:30, a feed, back asleep at 07:15 (after the usual 07:00), still asleep at 07:30.
    const logs = [...week(7).slice(0, -1), entry({ type: 'sleep', nap: false }, at(-1, 19, 30), at(0, 5, 30)), entry({ type: 'sleep', nap: false }, at(0, 7, 15), null)];
    const { items } = suggestedSchedule(logs, child, at(0, 7, 30));
    expect(items[0]).toEqual({ kind: 'wake', at: at(0, 7, 30) });
    expect(items.map((i) => i.kind)).toEqual(['wake', 'nap', 'nap', 'bedtime']);
    expect(items.at(-1)).toEqual({ kind: 'bedtime', at: at(0, 19, 30) });
  });

  it('leaves out a nap that would run into bedtime', () => {
    // One late nap until 16:30: nap 2 would start ~19:20, past the usual bedtime minus 90 min.
    const logs = [...week(7), entry({ type: 'sleep', nap: true }, at(0, 15), at(0, 16, 30))];
    expect(suggestedSchedule(logs, child, at(0, 17)).items.map((i) => i.kind)).toEqual(['wake', 'nap', 'bedtime']);
  });

  it('starts from the usual wake-up while still asleep after a night waking', () => {
    const logs = [...week(7).slice(0, -1), entry({ type: 'sleep', nap: false }, at(-1, 19, 30), at(0, 2)), entry({ type: 'sleep', nap: false }, at(0, 2, 30), null)];
    expect(suggestedSchedule(logs, child, at(0, 5)).items[0]).toEqual({ kind: 'wake', at: at(0, 7) });
  });
});

describe('newborns', () => {
  const newborn = { birthDate: '2026-10-20' };
  const firstNight = [entry({ type: 'sleep', nap: false }, at(-1, 22), at(0, 7))];

  it('get no planned day or bedtime until nights are logged, only the next sleep', () => {
    expect(suggestedSchedule(firstNight, newborn, at(0, 7, 30))).toMatchObject({ items: [], planned: false });
    const n = ageNorms(0);
    expect(predictNextSleep(firstNight, newborn, at(0, 7, 30))).toMatchObject({
      kind: 'sleep', basis: 'age', earliest: at(0, 7) + n.wakeMin * MIN, latest: at(0, 7) + n.wakeMax * MIN,
    });
    // Never "bedtime" in the afternoon: once the window has passed (slept unlogged, most likely), nothing.
    expect(predictNextSleep(firstNight, newborn, at(0, 15, 30))).toBeNull();
  });

  it('get a day filled with naps up to their own bedtime once nights are logged', () => {
    const logs = [-3, -2, -1, 0].map((d) => entry({ type: 'sleep', nap: false }, at(d - 1, 21), at(d, 7)));
    const { items, planned } = suggestedSchedule(logs, newborn, at(0, 7, 30));
    expect(planned).toBe(true);
    expect(items.at(-1)).toEqual({ kind: 'bedtime', at: at(0, 21) });
    // 47.5 min awake + 45 min nap, from 07:00, while a nap starts before 19:30.
    expect(items.filter((i) => i.kind === 'nap')).toHaveLength(8);
  });

  it("don't jump to bedtime in the afternoon when naps go unlogged", () => {
    const fiveWeeks = { birthDate: '2026-09-15' };
    const logs = [-3, -2, -1, 0].map((d) => entry({ type: 'sleep', nap: false }, at(d - 1, 21), at(d, 7)));
    expect(predictNextSleep(logs, fiveWeeks, at(0, 16, 30))).toBeNull();
    expect(predictNextSleep(logs, fiveWeeks, at(0, 18, 45))).toMatchObject({ kind: 'bedtime', earliest: at(0, 20, 30) });
    // The last nap leaves a wake window before the usual bedtime, which stays the plan's end.
    const { items } = suggestedSchedule(logs, fiveWeeks, at(0, 8));
    expect(items.at(-1)).toEqual({ kind: 'bedtime', at: at(0, 21) });
    const last = items.at(-2)!;
    expect(last.kind === 'nap' && at(0, 21) - last.end).toBeGreaterThanOrEqual(45 * MIN);
  });
});

describe('without history', () => {
  it('plans towards a typical bedtime from 3 months', () => {
    const fourMonths = { birthDate: '2026-06-20' };
    const { items, planned } = suggestedSchedule([], fourMonths, at(0, 8));
    expect(planned).toBe(true);
    expect(items.map((i) => i.kind)).toEqual(['wake', 'nap', 'nap', 'nap', 'nap', 'bedtime']);
    expect(items.at(-1)).toEqual({ kind: 'bedtime', at: at(0, 19, 30) });
  });
});

describe('night wakings', () => {
  it('treats night sleep logged in pieces as one night', () => {
    const logs = week(7).flatMap((l) => {
      if (l.payload.type !== 'sleep' || l.payload.nap !== false) return [l];
      // Split each night with a 30 min waking at 01:00.
      const oneAm = startOfNight(l.endedAt!) + 60 * MIN;
      return [entry({ type: 'sleep', nap: false }, l.startedAt, oneAm), entry({ type: 'sleep', nap: false }, oneAm + 30 * MIN, l.endedAt)];
    });
    const h = sleepHabits(logs, at(0, 8));
    expect(h.bedtimeClock).toBe(19.5 * 60);
    expect(h.wakeClock).toBe(7 * 60);
    expect(h.bedtimeWindow).toBe(270);
  });
});

describe('awake in the night', () => {
  // The usual night is 19:30–07:00; tonight ended early, at 04:00.
  const early = [...week(7).slice(0, -1), entry({ type: 'sleep', nap: false }, at(-1, 19, 30), at(0, 4))];

  it('is a night waking until the usual morning, or 3 h at most', () => {
    expect(isNightWaking(early, at(0, 4, 20))).toBe(true);
    expect(predictNextSleep(early, child, at(0, 4, 20))).toBeNull();
    // 3 h on, before 07:00: it was the day's start, and nap 1 is predicted from 04:00.
    expect(isNightWaking(early, at(0, 7, 1))).toBe(false);
    expect(predictNextSleep(early, child, at(0, 7, 1))).toMatchObject({ kind: 'nap', napIndex: 0, wakeAt: at(0, 4) });
    expect(suggestedSchedule(early, child, at(0, 7, 1)).items[0]).toEqual({ kind: 'wake', at: at(0, 4), logged: true });
  });

  it('counts a waking just after bedtime too, and not a late morning', () => {
    const late = [...week(7), entry({ type: 'sleep', nap: false }, at(0, 19, 30), at(0, 23, 30))];
    expect(isNightWaking(late, at(0, 23, 45))).toBe(true);
    expect(isNightWaking(week(7), at(0, 7, 15))).toBe(false);
  });
});

const startOfNight = (wake: number) => new Date(new Date(wake).setHours(0, 0, 0, 0)).getTime();

describe('bedtime from split nights', () => {
  it('takes bedtime from the first stretch of a night logged in two, more than 3 h apart', () => {
    // 19:30–22:30, awake until 02:00, then 02:00–07:00: the 02:00 stretch isn't a second bedtime.
    const logs = [];
    for (let d = -7; d < 0; d++) {
      logs.push(entry({ type: 'sleep', nap: false }, at(d - 1, 19, 30), at(d - 1, 22, 30)));
      logs.push(entry({ type: 'sleep', nap: false }, at(d, 2), at(d, 7)));
      logs.push(entry({ type: 'sleep', nap: true }, at(d, 10), at(d, 11)));
      logs.push(entry({ type: 'sleep', nap: true }, at(d, 14), at(d, 15)));
    }
    const habits = sleepHabits(logs, at(0, 19, 40));
    expect(habits.bedtimeClock).toBe(19.5 * 60);
    // The waking isn't a bedtime wake window: only 15:00 → 19:30 is.
    expect(habits.bedtimeWindow).toBe(270);
  });
});

describe('sleep habits at the edges', () => {
  it('counts nap indexes from whole days, even when the window starts mid-day', () => {
    // From 11:00 three days back: that day's first nap is cut off, its second is still nap 2.
    expect(sleepHabits(week(7), at(0, 11), 3).napLengths.get(1)).toBe(90);
  });

  it('only looks at sleeps up to `now` (backdating, or a sleep dated ahead)', () => {
    const now = at(-3, 12);
    const until = week(7).filter((l) => (l.endedAt ?? l.startedAt) <= now);
    expect(sleepHabits(week(7), now)).toEqual(sleepHabits(until, now));
  });

  it('takes the morning wake-up from mornings only', () => {
    // Every night in two stretches more than 3 h apart: 19:00–22:00 and 01:30–07:00.
    const logs = [];
    for (let d = -7; d < 0; d++) {
      logs.push(entry({ type: 'sleep', nap: false }, at(d - 1, 19), at(d - 1, 22)));
      logs.push(entry({ type: 'sleep', nap: false }, at(d, 1, 30), at(d, 7)));
    }
    expect(sleepHabits(logs, at(0, 12)).wakeClock).toBe(7 * 60);
  });

  it("isn't awake in the night after a night sleep marked in the morning", () => {
    const logs = [...week(7).slice(0, -1), entry({ type: 'sleep', nap: false }, at(-1, 19, 30), at(0, 4)), entry({ type: 'sleep', nap: false }, at(0, 7, 15), at(0, 8))];
    expect(isNightWaking(logs, at(0, 9))).toBe(false);
  });
});


describe('bedtime after the day\'s last nap', () => {
  // The week: nap 2 13:30–15:00, bedtime 19:30, so the usual stretch from the last nap to bedtime is 270 min.
  const day = (nap2: [number, number, number, number]) => [
    ...week(7),
    entry({ type: 'sleep', nap: true }, at(0, 9, 30), at(0, 10, 30)),
    entry({ type: 'sleep', nap: true }, at(0, nap2[0], nap2[1]), at(0, nap2[2], nap2[3])),
  ];
  const bedtimeAt = (nap2: [number, number, number, number], now: number) => {
    const p = predictNextSleep(day(nap2), child, now)!;
    expect(p.kind).toBe('bedtime');
    return (p.earliest + p.latest) / 2;
  };

  it('is halfway between the usual bedtime and the nap\'s end plus the usual stretch', () => {
    expect(bedtimeAt([13, 30, 15, 0], at(0, 15, 5))).toBe(at(0, 19, 30));
    // A 30-minute nap: 14:00 + 4:30 = 18:30, so 19:00; a 2-hour one: 20:00, so 19:45.
    expect(bedtimeAt([13, 30, 14, 0], at(0, 14, 5))).toBe(at(0, 19));
    expect(bedtimeAt([13, 30, 15, 30], at(0, 15, 35))).toBe(at(0, 19, 45));
  });

  it('stays within 90 min before and 60 min after the usual bedtime', () => {
    expect(bedtimeAt([11, 0, 11, 15], at(0, 11, 20))).toBe(at(0, 18));
    expect(bedtimeAt([15, 0, 18, 0], at(0, 18, 5))).toBe(at(0, 20, 30));
  });

  it('is the usual bedtime when the nap window passed (skipped, or not logged)', () => {
    const logs = [...week(7), entry({ type: 'sleep', nap: true }, at(0, 9, 30), at(0, 10, 30))];
    expect(predictNextSleep(logs, child, at(0, 16, 30))).toMatchObject({ kind: 'bedtime', earliest: at(0, 19), latest: at(0, 20) });
  });

  it('stays put through the evening, and the Schedule screen agrees', () => {
    // Nap 2 is done: no window passing later turns it into a skipped nap (that would bring back 19:30).
    for (const now of [at(0, 14, 5), at(0, 17, 31), at(0, 19, 5)]) {
      expect(bedtimeAt([13, 30, 14, 0], now)).toBe(at(0, 19));
      expect(suggestedSchedule(day([13, 30, 14, 0]), child, now).items.at(-1)).toEqual({ kind: 'bedtime', at: at(0, 19) });
    }
    // A late nap 1 that leaves no room for nap 2 ends the day's naps too.
    const late = [...week(7), entry({ type: 'sleep', nap: true }, at(0, 15), at(0, 16, 30))];
    for (const now of [at(0, 17), at(0, 20, 24)]) {
      const p = predictNextSleep(late, child, now)!;
      expect(p).toMatchObject({ kind: 'bedtime', earliest: at(0, 19, 45), latest: at(0, 20, 45) });
    }
  });

  it('leaves at least ¾ of the shortest wake window after a very late nap, without a cliff', () => {
    // 8 months: the shortest window is 135 min, so 101.25 min after a nap ending 19:00 (past the +60 limit of 20:30).
    expect(bedtimeAt([17, 45, 19, 0], at(0, 19, 5))).toBe(at(0, 19) + 101.25 * MIN);
  });
});

describe('after a rough night', () => {
  // About 28 months old: up 06:30, nap 12:45–14:00, bed 20:30. The first window: 375 min, blended 370.5.
  const toddler = { birthDate: '2024-06-01' };
  const days = (lastNight: [number, number][]) => {
    const logs = [];
    for (let d = -7; d < 0; d++) {
      logs.push(entry({ type: 'sleep', nap: false }, at(d - 1, 20, 30), at(d, 6, 30)));
      logs.push(entry({ type: 'sleep', nap: true }, at(d, 12, 45), at(d, 14)));
    }
    for (const [from, to] of lastNight) logs.push(entry({ type: 'sleep', nap: false }, from, to));
    return logs;
  };
  const firstNap = (logs: ReturnType<typeof days>, who = toddler) => {
    const p = predictNextSleep(logs, who, at(0, 6, 35))!;
    return (p.earliest + p.latest) / 2;
  };
  const usual = at(0, 6, 30) + 370.5 * MIN;

  it('brings the first nap forward, by ¾ of the extra time awake past 45 min, at most an hour', () => {
    expect(firstNap(days([[at(-1, 20, 30), at(0, 6, 30)]]))).toBe(usual);
    // Awake 01:00–02:45: 105 min more than usual, so 45 min earlier.
    expect(firstNap(days([[at(-1, 20, 30), at(0, 1)], [at(0, 2, 45), at(0, 6, 30)]]))).toBe(usual - 45 * MIN);
    // Awake 01:00–03:30: 150 min, capped at an hour.
    expect(firstNap(days([[at(-1, 20, 30), at(0, 1)], [at(0, 3, 30), at(0, 6, 30)]]))).toBe(usual - 60 * MIN);
  });

  it('counts a waking too long to merge (over 3 h), and the Schedule screen agrees', () => {
    const logs = days([[at(-1, 20, 30), at(-1, 23)], [at(0, 2, 30), at(0, 6, 30)]]);
    expect(firstNap(logs)).toBe(usual - 60 * MIN);
    const { items } = suggestedSchedule(logs, toddler, at(0, 6, 35));
    expect(items[1]).toMatchObject({ kind: 'nap', index: 0, start: usual - 60 * MIN });
  });

  it('counts overlapping pieces (kept both after a sync) once', () => {
    const night: [number, number][] = [[at(-1, 20, 30), at(0, 1)], [at(-1, 20, 30), at(0, 1)], [at(0, 2, 45), at(0, 6, 30)]];
    expect(firstNap(days(night))).toBe(usual - 45 * MIN);
  });

  it('measures against the nights before, not the one that just ended', () => {
    // Three nights of history, the last with 120 min awake, then 150 min tonight: usual is 0 min, so 60 min earlier
    // (with tonight counted as usual, the median would be 60 and the nap only 34 min earlier).
    const logs = days([[at(-1, 20, 30), at(0, 1)], [at(0, 3, 30), at(0, 6, 30)]])
      .filter((l) => l.startedAt >= at(-4, 12) && !(l.startedAt === at(-2, 20, 30) && l.endedAt === at(-1, 6, 30)))
      .concat([entry({ type: 'sleep', nap: false }, at(-2, 20, 30), at(-1, 1)), entry({ type: 'sleep', nap: false }, at(-1, 3), at(-1, 6, 30))]);
    expect(firstNap(logs)).toBe(usual - 60 * MIN);
  });

  it('needs at least 90 min more awake than usual, and 18 months of age', () => {
    expect(firstNap(days([[at(-1, 20, 30), at(0, 1)], [at(0, 2, 15), at(0, 6, 30)]]))).toBe(usual);
    const baby = { birthDate: '2026-02-15' };
    const rough = days([[at(-1, 20, 30), at(0, 1)], [at(0, 3, 30), at(0, 6, 30)]]);
    expect(firstNap(rough, baby)).toBe(firstNap(days([[at(-1, 20, 30), at(0, 6, 30)]]), baby));
  });
});
