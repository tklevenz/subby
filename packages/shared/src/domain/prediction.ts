import type { Child } from '../schemas/child.schema';
import type { LogEntry } from '../schemas/log.schema';
import { growthAgeMonths } from './growth';
import { NIGHT_GAP_MS, isSleepEntry as isSleep, type SleepEntry } from './nights';
import { isNap, addDays } from './stats';
import { startOfDay } from './time';

// SweetSpot-style nap prediction, entirely on device: typical wake windows for the
// baby's age, nudged towards the baby's own last 7 days.

const MIN = 60_000;
const H = 60 * MIN;

export type AgeNorms = {
  /** Typical awake time between sleeps, minutes. */
  wakeMin: number;
  wakeMax: number;
  naps: number;
  /** Typical nap length, minutes. */
  napLength: number;
  /**
   * Typical bedtime, minutes after midnight: the day's plan ends there until the baby's own bedtime is known.
   * null under 3 months: newborns don't keep a schedule yet (no planned day, no bedtime, just the next sleep).
   */
  bedtime: number | null;
};

const BED = 19.5 * 60;

/** Common pediatric sleep guidance; a starting point, not a rule. Upper bound in months (exclusive). */
const AGE_NORMS: [maxMonths: number, norms: AgeNorms][] = [
  [1, { wakeMin: 35, wakeMax: 60, naps: 5, napLength: 45, bedtime: null }],
  [3, { wakeMin: 60, wakeMax: 90, naps: 4, napLength: 60, bedtime: null }],
  [5, { wakeMin: 75, wakeMax: 120, naps: 4, napLength: 60, bedtime: BED }],
  [7, { wakeMin: 120, wakeMax: 150, naps: 3, napLength: 75, bedtime: BED }],
  [9, { wakeMin: 135, wakeMax: 180, naps: 2, napLength: 90, bedtime: BED }],
  [12, { wakeMin: 150, wakeMax: 210, naps: 2, napLength: 90, bedtime: BED }],
  [15, { wakeMin: 180, wakeMax: 240, naps: 2, napLength: 90, bedtime: BED }],
  [18, { wakeMin: 240, wakeMax: 330, naps: 1, napLength: 120, bedtime: BED }],
  [24, { wakeMin: 300, wakeMax: 360, naps: 1, napLength: 120, bedtime: BED }],
  [Infinity, { wakeMin: 330, wakeMax: 390, naps: 1, napLength: 105, bedtime: BED }],
];

export function ageNorms(months: number): AgeNorms {
  return AGE_NORMS.find(([max]) => months < max)![1];
}

/**
 * The bedtime a day is planned towards: the baby's own (last 7 days), else the age norm; null for a newborn whose
 * nights aren't logged yet, who gets no planned day.
 */
const planBedtime = (habits: SleepHabits, norms: AgeNorms) => habits.bedtimeClock ?? norms.bedtime;

/**
 * Naps in a day: the baby's own count, else the age norm. Under 3 months (no norm bedtime) as many as fit before
 * bedtime: newborns sleep on and off all day, so a low logged count means naps went unlogged.
 */
const plannedNaps = (habits: SleepHabits, norms: AgeNorms) => (norms.bedtime === null ? Infinity : (habits.napsPerDay ?? norms.naps));


const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/**
 * Completed sleeps, oldest first. Night sleep logged in pieces (night wakings) is merged
 * into one night, so bedtime is its first start and the morning wake-up its last end.
 */
function completedSleeps(logs: LogEntry[]): SleepEntry[] {
  const sorted = logs
    .filter((l): l is SleepEntry => isSleep(l) && l.endedAt !== null)
    .sort((a, b) => a.startedAt - b.startedAt);
  const out: SleepEntry[] = [];
  for (const s of sorted) {
    const prev = out.at(-1);
    if (prev && !isNap(prev) && !isNap(s) && s.startedAt - prev.endedAt! < NIGHT_GAP_MS) {
      out[out.length - 1] = { ...prev, endedAt: Math.max(prev.endedAt!, s.endedAt!) };
    } else out.push(s);
  }
  return out;
}

/**
 * `cur` is the same night as `prev`, after a waking too long to merge (over NIGHT_GAP_MS, logged as a second night
 * sleep): not a bedtime, and the time awake between them not a wake window. Over 10 h apart they're two nights.
 */
const continuesNight = (prev: SleepEntry, cur: SleepEntry) => !isNap(prev) && !isNap(cur) && cur.startedAt - prev.endedAt! < 10 * H;

export type WakeWindow = {
  /** 0 = first window after night sleep, 1 = after the first nap, … */
  index: number;
  minutes: number;
  /** The sleep that ended this window was night sleep (i.e. this was the bedtime window). */
  beforeNight: boolean;
};

/** Wake windows between consecutive completed sleeps since `since`. Gaps over 10 h are treated as missing data. */
export function wakeWindows(logs: LogEntry[], since: number): WakeWindow[] {
  const sleeps = completedSleeps(logs);
  const out: WakeWindow[] = [];
  let index = 0;
  for (let i = 1; i < sleeps.length; i++) {
    const prev = sleeps[i - 1];
    const cur = sleeps[i];
    const gap = cur.startedAt - prev.endedAt!;
    // A gap over 10 h is a night that wasn't logged: the count of naps starts again.
    index = isNap(prev) && gap <= 10 * H ? index + 1 : 0;
    if (cur.startedAt < since || gap <= 0 || gap > 10 * H || continuesNight(prev, cur)) continue;
    out.push({ index, minutes: gap / MIN, beforeNight: !isNap(cur) });
  }
  return out;
}

/** Minutes after local midnight; evening bedtimes after midnight count as 24 h+. */
function clockMinutes(t: number, wrapBefore = 12 * 60): number {
  // The wall clock, not time since midnight (an hour off on DST days).
  const d = new Date(t);
  const m = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / MIN;
  return m < wrapBefore ? m + 24 * 60 : m;
}

export type SleepHabits = {
  /** Median wake-window minutes per nap index (≥ 3 samples). */
  napWindows: Map<number, number>;
  bedtimeWindow: number | null;
  /** Median clock time (minutes after midnight, may exceed 24 h) of night-sleep starts. */
  bedtimeClock: number | null;
  /** Median clock time of the morning wake-up (end of night sleep). */
  wakeClock: number | null;
  /** Median nap length per nap index, minutes. */
  napLengths: Map<number, number>;
  /** Median length of any nap, minutes. */
  napLength: number | null;
  /** The most naps at least `NAP_DAY_SHARE` of the days had (0 when naps are rarely taken or logged). */
  napsPerDay: number | null;
  /** Median minutes awake in a night (its wakings, a long one between two stretches included), before today's. */
  nightAwake: number | null;
};

const MIN_SAMPLES = 3;
/**
 * A nap counts as part of the day when at least this share of days had it. A median would drop it as soon as most
 * days skip it (a nap being phased out, or days it went unlogged), and predict bedtime in the morning; predicting a
 * nap costs little, since the prediction moves on to bedtime once the nap window has passed.
 */
const NAP_DAY_SHARE = 0.3;
/**
 * Half the predicted window when it comes from the baby's own history, minutes. Replaying two years of real
 * history put the actual start within ±30 min about half the time (±15 min: a third).
 */
const RANGE_MIN = 30;
/**
 * Bedtime after a nap logged today is halfway between the usual bedtime and the nap's end plus the usual stretch
 * from the last nap to bedtime, at most this much earlier or later than the usual one, minutes. Real bedtimes sit
 * between the clock and how long the baby has been up (toddler studies find the same: a longer or later nap, a later
 * sleep onset). Replayed on the Baby Buddy history (before Subby's predictions could steer it): the average miss
 * 35 → 23 min, within ±30 min 55 → 76 %; tighter limits (45/20), or never later, were worse.
 */
const BEDTIME_EARLIER = 90;
const BEDTIME_LATER = 60;
/**
 * A rough night: at least this many minutes more awake than usual. From `ROUGH_NIGHT_MONTHS`, the first nap then
 * comes earlier, by ¾ of the extra time past 45 min, at most an hour (or a quarter of the window). Replayed, it only
 * helped from about 18 months (as a baby, the first nap kept its time after a rough night); rough nights are rare, so
 * it's kept cautious. How long the night was doesn't count: a short night is mostly an early start, and the first nap
 * then holds to the clock, if anything.
 */
const ROUGH_NIGHT_MIN = 90;
const ROUGH_NIGHT_MONTHS = 18;

/**
 * Minutes awake within a night sleep merged by `completedSleeps`: the gaps between its pieces. Pieces that overlap
 * (two devices logging the same sleep, kept both) don't hide a waking.
 */
function awakeWithin(night: SleepEntry, sleeps: SleepEntry[]): number {
  const pieces = sleeps
    .filter((s) => !isNap(s) && s.endedAt !== null && s.startedAt >= night.startedAt && s.endedAt <= night.endedAt!)
    .sort((a, b) => a.startedAt - b.startedAt);
  let awake = 0;
  let end = night.startedAt;
  for (const p of pieces) {
    awake += Math.max(0, p.startedAt - end);
    end = Math.max(end, p.endedAt!);
  }
  return (awake + Math.max(0, night.endedAt! - end)) / MIN;
}

/** Minutes awake in the night ending with `completed[i]`, with the stretches before it that it continues. */
function nightAwake(completed: SleepEntry[], i: number, sleeps: SleepEntry[]): number {
  let m = awakeWithin(completed[i], sleeps);
  for (; i > 0 && continuesNight(completed[i - 1], completed[i]); i--) {
    m += (completed[i].startedAt - completed[i - 1].endedAt!) / MIN + awakeWithin(completed[i - 1], sleeps);
  }
  return m;
}

/** A night that ended in the morning (not one continued by a later stretch, or a sleep ending in the evening). */
const endsNight = (completed: SleepEntry[], i: number) =>
  !isNap(completed[i]) &&
  new Date(completed[i].endedAt!).getHours() < 14 &&
  !(i + 1 < completed.length && continuesNight(completed[i], completed[i + 1]));

/** The baby's own patterns over the 7 days before `now`. */
export function sleepHabits(all: LogEntry[], now: number, days = 7): SleepHabits {
  // Nothing after `now`: a sleep backdated into the past is judged by what came before it.
  const logs = all.filter((l) => (l.endedAt ?? l.startedAt) <= now);
  const since = now - days * 24 * H;
  const windows = wakeWindows(logs, since);
  const group = (pred: (w: WakeWindow) => boolean) => windows.filter(pred).map((w) => w.minutes);

  const napWindows = new Map<number, number>();
  for (const i of new Set(windows.filter((w) => !w.beforeNight).map((w) => w.index))) {
    const xs = group((w) => !w.beforeNight && w.index === i);
    if (xs.length >= MIN_SAMPLES) napWindows.set(i, median(xs)!);
  }
  const bedXs = group((w) => w.beforeNight);

  const completed = completedSleeps(logs);
  const recent = completed.filter((l) => l.startedAt >= since);
  const nights = recent.filter((l) => !isNap(l));
  // The morning wake-up comes from mornings: a stretch that ended in the evening (a long waking after it) isn't one.
  const mornings = nights.filter((n) => new Date(n.endedAt!).getHours() < 14);
  const naps = recent.filter(isNap);
  const pieces = logs.filter(isSleep);
  // Nights before today's: the one that just ended is measured against them, not against itself.
  const awake = completed.flatMap((n, i) =>
    n.startedAt >= since && n.endedAt! < startOfDay(now) && endsNight(completed, i) ? [nightAwake(completed, i, pieces)] : [],
  );
  // Bedtime is each night's first stretch: a stretch after a long waking would pull it towards midnight and beyond.
  const bedtimes = nights.filter((n) => {
    const prev = completed[completed.indexOf(n) - 1];
    return !prev || !continuesNight(prev, n);
  });

  // Nap lengths by index within the day (naps since the morning wake-up), counted over whole days: the window
  // may start mid-day, and that day's afternoon nap is still its second.
  const napLengths = new Map<number, number[]>();
  let idx = 0;
  let prevWasNight = true;
  let prevEnd = -Infinity;
  for (const s of completed) {
    // Over 10 h since the last sleep: a night that wasn't logged.
    if (!isNap(s) || s.startedAt - prevEnd > 10 * H) prevWasNight = true;
    prevEnd = s.endedAt!;
    if (!isNap(s)) continue;
    idx = prevWasNight ? 0 : idx + 1;
    prevWasNight = false;
    if (s.startedAt >= since) napLengths.set(idx, [...(napLengths.get(idx) ?? []), (s.endedAt! - s.startedAt) / MIN]);
  }

  return {
    napWindows,
    bedtimeWindow: bedXs.length >= MIN_SAMPLES ? median(bedXs) : null,
    bedtimeClock: bedtimes.length >= MIN_SAMPLES ? median(bedtimes.map((n) => clockMinutes(n.startedAt))) : null,
    wakeClock: mornings.length >= MIN_SAMPLES ? median(mornings.map((n) => clockMinutes(n.endedAt!, 0))) : null,
    napLengths: new Map(
      [...napLengths].filter(([, xs]) => xs.length >= MIN_SAMPLES).map(([i, xs]) => [i, median(xs)!]),
    ),
    napLength: naps.length >= MIN_SAMPLES ? median(naps.map((n) => (n.endedAt! - n.startedAt) / MIN)) : null,
    // Over complete days with a logged morning wake-up (so zero-nap days count too).
    napsPerDay: (() => {
      const days = [...new Set(nights.map((n) => startOfDay(n.endedAt!)))].filter((d) => d < startOfDay(now));
      if (days.length < MIN_SAMPLES) return null;
      const counts = days.map((d) => naps.filter((n) => startOfDay(n.startedAt) === d).length);
      for (let k = Math.max(...counts); k > 0; k--) if (counts.filter((c) => c >= k).length >= NAP_DAY_SHARE * days.length) return k;
      return 0;
    })(),
    nightAwake: awake.length >= MIN_SAMPLES ? median(awake) : null,
  };
}

/**
 * Minutes the first wake window is shortened after the night `completed[i]`: from `ROUGH_NIGHT_MONTHS`, when the baby
 * was awake at least `ROUGH_NIGHT_MIN` more than usual (the baby's own usual only).
 */
function roughNightShift(completed: SleepEntry[], i: number, sleeps: SleepEntry[], habits: SleepHabits, months: number, windowMin: number): number {
  if (months < ROUGH_NIGHT_MONTHS || habits.nightAwake === null || !endsNight(completed, i)) return 0;
  const extra = nightAwake(completed, i, sleeps) - habits.nightAwake;
  return extra < ROUGH_NIGHT_MIN ? 0 : Math.min(0.75 * (extra - 45), 60, 0.25 * windowMin);
}

/**
 * Bedtime once the day's naps are done, from the last wake-up. After a nap logged today, halfway between the usual
 * bedtime and the nap's end plus the usual stretch to bedtime (see `BEDTIME_EARLIER`); otherwise (the nap skipped or
 * unlogged, or no history) the usual one, since the morning's wake-up says little about bedtime. At least ¾ of the
 * shortest wake window after waking (a late nap: no cliff to a full window's length a minute later).
 */
function bedtimeAfter(wakeAt: number, usualBedtime: number, afterLoggedNap: boolean, habits: SleepHabits, norms: AgeNorms): number {
  let at = usualBedtime;
  if (afterLoggedNap && habits.bedtimeClock !== null && habits.bedtimeWindow !== null) {
    const tired = wakeAt + habits.bedtimeWindow * MIN;
    at = Math.min(Math.max((usualBedtime + tired) / 2, usualBedtime - BEDTIME_EARLIER * MIN), usualBedtime + BEDTIME_LATER * MIN);
  }
  return Math.max(at, wakeAt + norms.wakeMin * 0.75 * MIN);
}

export type SleepPrediction = {
  /** 'sleep': a newborn without a planned day (no nap count, no bedtime), only the next sleep. */
  kind: 'nap' | 'bedtime' | 'sleep';
  earliest: number;
  latest: number;
  /** 'personal' when the baby's own history shaped it, else age-based. */
  basis: 'age' | 'personal';
  wakeAt: number;
  /** Nap number today (0-based) when kind is 'nap'. */
  napIndex: number;
  /** Expected nap length in minutes (this nap index, else any nap, else the age norm); null for bedtime. */
  napMinutes: number | null;
};

/** Personal median pulled 30 % towards the age norm, kept within a sane band around it. */
function blend(personal: number | null | undefined, norms: AgeNorms): { center: number; personal: boolean } {
  const ageMid = (norms.wakeMin + norms.wakeMax) / 2;
  if (personal == null) return { center: ageMid, personal: false };
  const c = personal * 0.7 + ageMid * 0.3;
  return { center: Math.min(Math.max(c, norms.wakeMin * 0.75), norms.wakeMax * 1.25), personal: true };
}

/**
 * A nap starting at `start` is too late for the day: it starts within 90 min of bedtime, or ends without at least
 * the shortest wake window (×0.75, the same floor bedtime uses) left before it.
 */
const napRunsIntoBedtime = (start: number, napMinutes: number, bedtime: number, norms: AgeNorms) =>
  start > bedtime - 90 * MIN || start + (napMinutes + norms.wakeMin * 0.75) * MIN > bedtime;

/** Clock time (minutes after midnight, may exceed 24 h) on the day of `ref`. */
const atClock = (ref: number, minutes: number) => {
  // Set on the wall clock (adding minutes to midnight is an hour off on DST days).
  const d = new Date(addDays(startOfDay(ref), Math.floor(minutes / 1440)));
  const m = minutes % 1440;
  d.setHours(Math.floor(m / 60), Math.floor(m % 60), Math.round(((m % 1) * MIN) / 1000));
  return d.getTime();
};

/**
 * Whether being awake after `night` (a night sleep, merged) is still a night waking at `now`: it ended at least
 * 90 min before the usual wake-up that follows its start, that wake-up hasn't come yet, and less than
 * NIGHT_GAP_MS have passed (after that, a further sleep would be a new night). Otherwise it was the day's start,
 * an early one maybe, and the day's naps are predicted from it.
 */
function stillNight(night: SleepEntry, now: number, usualWake: number | null): boolean {
  const clock = usualWake ?? 6 * 60;
  // Begun after the usual wake-up and before the afternoon: that's the day, whatever it was marked as.
  const startClock = clockMinutes(night.startedAt, 0);
  if (startClock >= clock && startClock < 14 * 60) return false;
  let morning = atClock(night.startedAt, clock);
  if (morning <= night.startedAt) morning = atClock(addDays(startOfDay(night.startedAt), 1), clock);
  return night.endedAt! < morning - 90 * MIN && now < morning && now - night.endedAt! < NIGHT_GAP_MS;
}

/** Awake in the night (after a night sleep, before the usual morning): Home shows how long they've slept tonight. */
export function isNightWaking(logs: LogEntry[], now: number): boolean {
  const sleeps = logs.filter(isSleep);
  if (sleeps.some((s) => s.endedAt === null)) return false;
  const last = completedSleeps(sleeps).at(-1);
  return !!last && !isNap(last) && stillNight(last, now, sleepHabits(sleeps, now).wakeClock);
}

/**
 * When the baby will likely be ready for the next sleep, or null while asleep / without a
 * recent wake-up. `logs` needs at least the last 7 days of sleep. Bedtime is the baby's usual one, else the age
 * norm's; a newborn without logged nights gets `kind: 'sleep'` (no nap count or bedtime).
 */
export function predictNextSleep(
  logs: LogEntry[],
  child: Pick<Child, 'birthDate'>,
  now: number,
): SleepPrediction | null {
  const sleeps = logs.filter(isSleep);
  if (sleeps.some((s) => s.endedAt === null)) return null;
  const last = completedSleeps(sleeps).at(-1);
  if (!last) return null;

  const months = growthAgeMonths(child, now);
  const norms = ageNorms(months);
  const habits = sleepHabits(sleeps, now);
  const wakeAt = last.endedAt!;

  // Awake in the night: nothing to predict until it turns out to be the day's start.
  if (!isNap(last) && stillNight(last, now, habits.wakeClock)) return null;

  // Which nap comes next today: count naps since the last night sleep.
  const sorted = completedSleeps(sleeps);
  // A gap over 10 h between naps is a night that wasn't logged: yesterday's naps don't count.
  let napIndex = 0;
  for (let i = sorted.length - 1; i >= 0 && isNap(sorted[i]); i--) {
    napIndex++;
    if (i > 0 && sorted[i].startedAt - sorted[i - 1].endedAt! > 10 * H) break;
  }

  const napsPerDay = plannedNaps(habits, norms);
  const nap = blend(habits.napWindows.get(napIndex), norms);
  // After a rough night the first nap comes earlier (the window's own history only).
  const shift = napIndex === 0 && nap.personal ? roughNightShift(sorted, sorted.length - 1, sleeps, habits, months, nap.center) : 0;
  const napStart = wakeAt + (nap.center - shift) * MIN;
  const bedClock = planBedtime(habits, norms);
  const bedtimeClock = bedClock !== null ? atClock(wakeAt, bedClock) : null;
  // Without a recent wake-up (a night or naps went unlogged), nothing: over 12 h awake, unless the day's bedtime is
  // still to come or only just passed (a toddler up at 06:30 with a 20:30 bedtime and the nap skipped or unlogged).
  if (now - wakeAt > 12 * H && (bedtimeClock === null || now > bedtimeClock + 2 * H)) return null;

  const half = nap.personal ? RANGE_MIN : (norms.wakeMax - norms.wakeMin) / 2;
  const napMinutes = habits.napLengths.get(napIndex) ?? habits.napLength ?? norms.napLength;

  // A newborn without a planned day: just the next sleep, until its window has passed (slept unlogged, most likely).
  if (bedtimeClock === null) {
    if (napStart + (half + 30) * MIN < now) return null;
    return {
      kind: 'sleep',
      earliest: napStart - half * MIN,
      latest: napStart + half * MIN,
      basis: nap.personal ? 'personal' : 'age',
      wakeAt,
      napIndex,
      napMinutes,
    };
  }

  // Bedtime once the day's naps are done, when a nap would run into the usual bedtime, or
  // when the nap window has already passed (skipped, or not logged).
  const passed = napStart + (half + 30) * MIN < now;
  // Under 3 months a passed window means naps go unlogged, not that the day's are done: nothing until bedtime is next.
  if (passed && norms.bedtime === null && !napRunsIntoBedtime(now + nap.center * MIN, napMinutes, bedtimeClock, norms)) return null;
  // The day's naps are done (not the same as a passed window, which can come after them too: that's a nap skipped).
  const napsDone = napIndex >= napsPerDay || napRunsIntoBedtime(napStart, napMinutes, bedtimeClock, norms);
  const isBedtime = napsDone || passed;

  if (isBedtime) {
    const bed = blend(habits.bedtimeWindow, norms);
    // After today's last nap, by how it went; when a nap was still due (skipped or unlogged), the usual bedtime.
    const center = bedtimeAfter(wakeAt, bedtimeClock, isNap(last) && napsDone, habits, norms);
    return {
      kind: 'bedtime',
      earliest: center - RANGE_MIN * MIN,
      latest: center + RANGE_MIN * MIN,
      basis: bed.personal || habits.bedtimeClock !== null ? 'personal' : 'age',
      wakeAt,
      napIndex,
      napMinutes: null,
    };
  }

  return {
    kind: 'nap',
    earliest: napStart - half * MIN,
    latest: napStart + half * MIN,
    basis: nap.personal ? 'personal' : 'age',
    wakeAt,
    napIndex,
    napMinutes,
  };
}

export type ScheduleItem =
  | { kind: 'wake'; at: number; logged?: true }
  /** `running`: a nap still going; `end` is when it would usually end (or now). */
  | { kind: 'nap'; start: number; end: number; index: number; logged?: true; running?: true }
  | { kind: 'bedtime'; at: number; logged?: true };

/**
 * A suggested day: morning wake-up, naps and bedtime. Uses what today already logged (the wake-up, naps so far,
 * bedtime once it started) and predicts the rest from there; without a logged wake-up, the usual one (or 07:00).
 * Towards the usual bedtime, else the age norm's. A newborn without logged nights gets no plan (`planned: false`).
 */
export function suggestedSchedule(
  logs: LogEntry[],
  child: Pick<Child, 'birthDate'>,
  now: number,
): { items: ScheduleItem[]; basis: 'age' | 'personal'; norms: AgeNorms; planned: boolean } {
  const months = growthAgeMonths(child, now);
  const norms = ageNorms(months);
  const habits = sleepHabits(logs, now);
  const today = startOfDay(now);
  const bedClock = planBedtime(habits, norms);
  // A newborn whose nights aren't logged yet: no planned day.
  if (bedClock === null) return { items: [], basis: basis(habits), norms, planned: false };

  // Today's logged wake-up, unless the night may not be over: awake in the night, or back asleep since.
  const usualWake = habits.wakeClock ?? 7 * 60;
  const completed = completedSleeps(logs);
  const night = completed.filter((l) => !isNap(l) && l.endedAt! >= today && l.endedAt! < today + 14 * H).at(-1);
  const backAsleep = night && logs.some((l) => isSleep(l) && l.endedAt === null && !isNap(l) && l.startedAt - night.endedAt! < NIGHT_GAP_MS);
  const wakeLogged = night !== undefined && !backAsleep && !stillNight(night, now, habits.wakeClock);
  // Back asleep past the usual wake-up: still this morning's night, so the day starts no earlier than now (and that
  // stretch isn't tonight's bedtime).
  const wake = wakeLogged ? night.endedAt! : backAsleep ? Math.max(atClock(today, usualWake), now) : atClock(today, usualWake);
  const napLength = (i: number) => (habits.napLengths.get(i) ?? habits.napLength ?? norms.napLength) * MIN;
  const usualBedtime = atClock(today, bedClock);

  const items: ScheduleItem[] = [{ kind: 'wake', at: wake, ...(wakeLogged ? { logged: true as const } : {}) }];
  let t = wake;
  let index = 0;
  // What today logged since the wake-up: naps, and bedtime once the night started.
  const logged = logs.filter((l): l is SleepEntry => isSleep(l) && l.startedAt >= wake && l.startedAt <= now).sort((a, b) => a.startedAt - b.startedAt);
  for (const s of logged) {
    if (!isNap(s)) {
      items.push({ kind: 'bedtime', at: s.startedAt, logged: true });
      return { items, basis: basis(habits), norms, planned: true };
    }
    const running = s.endedAt === null;
    const end = running ? Math.max(now, s.startedAt + napLength(index)) : s.endedAt!;
    items.push({ kind: 'nap', start: s.startedAt, end, index, logged: true, ...(running ? { running: true as const } : {}) });
    t = end;
    index++;
  }

  // The rest of the day, from the last wake-up. A nap that would run into the usual bedtime is left out.
  const napsPerDay = plannedNaps(habits, norms);
  for (; index < napsPerDay; index++) {
    const win = blend(habits.napWindows.get(index), norms);
    // The first nap after a rough night, when nothing was logged since: earlier, as on Home.
    const shift = index === 0 && wakeLogged && win.personal ? roughNightShift(completed, completed.indexOf(night), logs.filter(isSleep), habits, months, win.center) : 0;
    const start = t + (win.center - shift) * MIN;
    if (napRunsIntoBedtime(start, napLength(index) / MIN, usualBedtime, norms)) break;
    const end = start + napLength(index);
    items.push({ kind: 'nap', start, end, index });
    t = end;
  }
  // Bedtime follows the day's last nap once that one is logged (no planned nap after it), as on Home.
  const last = items.at(-1)!;
  items.push({ kind: 'bedtime', at: bedtimeAfter(t, usualBedtime, last.kind === 'nap' && last.logged === true, habits, norms) });
  return { items, basis: basis(habits), norms, planned: true };
}

const basis = (habits: SleepHabits): 'age' | 'personal' =>
  habits.napWindows.size > 0 || habits.bedtimeClock !== null || habits.napsPerDay !== null ? 'personal' : 'age';
