import { describe, expect, it } from 'vitest';
import { activeDays, shouldAskForReview, type ReviewPromptState } from '../domain/reviewPrompt';
import { entry } from './fixtures';

/** Local wall-clock time (tests run in Europe/Berlin). */
const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const diaper = (t: number) => entry({ type: 'diaper', condition: 'wet' }, t);

describe('activeDays', () => {
  const now = at(2027, 1, 10, 14);

  it('counts distinct local days in the last week, today included', () => {
    const logs = [diaper(at(2027, 1, 10, 8)), diaper(at(2027, 1, 10, 9)), diaper(at(2027, 1, 9, 23, 59)), diaper(at(2027, 1, 4, 0, 5))];
    expect(activeDays(logs, now)).toBe(3);
  });

  it('leaves out older, future, deleted and imported entries', () => {
    const deleted = { ...diaper(at(2027, 1, 8)), isDeleted: true };
    const imported = { ...diaper(at(2027, 1, 7)), importRef: 'babybuddy:x:changes:1' };
    const logs = [diaper(at(2027, 1, 3, 23)), diaper(at(2027, 1, 11)), deleted, imported];
    expect(activeDays(logs, now)).toBe(0);
  });

  it('steps days on the wall clock across a DST change', () => {
    // Berlin goes to summer time on 28 March 2027: the week back from 31 March still starts on the 25th.
    const logs = [diaper(at(2027, 3, 25, 0, 30)), diaper(at(2027, 3, 24, 23, 30))];
    expect(activeDays(logs, at(2027, 3, 31, 12))).toBe(1);
  });
});

describe('shouldAskForReview', () => {
  const state: ReviewPromptState = { since: at(2027, 1, 1, 10), askedAt: null, askedVersion: null };
  const ask = (now: number, s: Partial<ReviewPromptState> = {}, days = 3, version = '1.0.3') =>
    shouldAskForReview({ now, state: { ...state, ...s }, version, activeDays: days });

  it('asks a week in, in the daytime, after a few days of use', () => {
    expect(ask(at(2027, 1, 8, 10))).toBe(true);
  });

  it('waits for the first week', () => {
    expect(ask(at(2027, 1, 8, 9, 59))).toBe(false);
  });

  it('only in the daytime', () => {
    expect(ask(at(2027, 1, 9, 8, 59))).toBe(false);
    expect(ask(at(2027, 1, 9, 9))).toBe(true);
    expect(ask(at(2027, 1, 9, 19, 59))).toBe(true);
    expect(ask(at(2027, 1, 9, 20))).toBe(false);
    expect(ask(at(2027, 1, 9, 3))).toBe(false);
  });

  it('needs entries on a few days', () => {
    expect(ask(at(2027, 1, 9), {}, 2)).toBe(false);
  });

  it('once per version, and not again for months', () => {
    const asked = { askedAt: at(2027, 1, 9), askedVersion: '1.0.3' };
    expect(ask(at(2027, 6, 1), asked)).toBe(false);
    expect(ask(at(2027, 3, 1), asked, 3, '1.0.4')).toBe(false);
    expect(ask(at(2027, 5, 9, 12), asked, 3, '1.0.4')).toBe(true);
  });
});
