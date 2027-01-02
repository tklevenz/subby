import type { LogEntry } from '../schemas/log.schema';
import { addDays } from './stats';
import { startOfDay } from './time';

/**
 * When the app may ask the store for its rating prompt (X9). The stores decide whether it really shows (Apple at
 * most 3 times a year, Google by a quota of its own), so this only keeps it to calm moments of someone who uses
 * Subby: never in the first week, on a device that logged on a few days lately, in the daytime, once per version
 * and at most every few months. Nothing here is shown to the person (no counts, no progress).
 */
export type ReviewPromptState = {
  /** When this device first ran with a child (device-local; an update sets it, so existing users wait too). */
  since: number;
  /** The last time the prompt was asked for, and in which app version. */
  askedAt: number | null;
  askedVersion: string | null;
};

/** Days after `since` before the first ask. */
export const REVIEW_FIRST_DAYS = 7;
/** Days with an entry, in the last `REVIEW_ACTIVE_WINDOW` days. */
export const REVIEW_ACTIVE_DAYS = 3;
export const REVIEW_ACTIVE_WINDOW = 7;
/** Days between asks, even across versions. */
export const REVIEW_AGAIN_DAYS = 120;
/** Local hours when asking is fine: [from, to). Not at night, when a parent is logging half asleep. */
export const REVIEW_HOURS: readonly [number, number] = [9, 20];

/**
 * Distinct local days with an entry in the last `window` days (today included). Imported and deleted entries don't
 * count: they aren't use of the app.
 */
export function activeDays(logs: readonly LogEntry[], now: number, window = REVIEW_ACTIVE_WINDOW): number {
  const from = addDays(startOfDay(now), 1 - window);
  const days = new Set<number>();
  for (const l of logs) {
    if (l.isDeleted || l.importRef || l.startedAt < from || l.startedAt > now) continue;
    days.add(startOfDay(l.startedAt));
  }
  return days.size;
}

export function shouldAskForReview(input: {
  now: number;
  state: ReviewPromptState;
  version: string;
  /** `activeDays` of the entries this device has loaded. */
  activeDays: number;
}): boolean {
  const { now, state, version } = input;
  const hour = new Date(now).getHours();
  if (hour < REVIEW_HOURS[0] || hour >= REVIEW_HOURS[1]) return false;
  if (now < addDays(state.since, REVIEW_FIRST_DAYS)) return false;
  if (input.activeDays < REVIEW_ACTIVE_DAYS) return false;
  if (state.askedVersion === version) return false;
  if (state.askedAt !== null && now < addDays(state.askedAt, REVIEW_AGAIN_DAYS)) return false;
  return true;
}
