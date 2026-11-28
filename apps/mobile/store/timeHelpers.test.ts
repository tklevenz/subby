import { describe, expect, it, vi } from 'vitest';
import { setLocale } from '@subby/shared/i18n';

vi.mock('./useSettingsStore', () => ({}));
const { formatDayInline, formatDayLabel, fromIsoDate, toIsoDate, weekdayDate } = await import('./timeHelpers');

setLocale('en');
const at = (iso: string) => new Date(iso).getTime(); // local time (TZ=Europe/Berlin)

describe('formatDayLabel / formatDayInline', () => {
  const now = at('2026-11-20T09:00');

  it('says today and yesterday by calendar day', () => {
    expect(formatDayLabel(at('2026-11-20T00:05'), now)).toBe('Today');
    expect(formatDayLabel(at('2026-11-19T23:55'), now)).toBe('Yesterday');
    expect(formatDayInline(at('2026-11-20T08:00'), now)).toBe('today');
    expect(formatDayInline(at('2026-11-19T01:00'), now)).toBe('yesterday');
  });

  it('names other days, with the year only when it is not this one', () => {
    expect(formatDayLabel(at('2026-11-18T12:00'), now)).toBe('Wed, Nov 18');
    expect(formatDayLabel(at('2025-11-18T12:00'), now)).toBe('Tue, Nov 18, 2025');
    expect(formatDayInline(at('2026-11-18T12:00'), now)).toBe('on Wed, Nov 18');
  });

  it('finds yesterday across a clock change (a 25-hour day)', () => {
    // Clocks went back on Oct 25: midnight to midnight was 25 hours, so "24 h before today" is still Oct 25.
    const monday = at('2026-10-26T10:00');
    expect(formatDayLabel(at('2026-10-25T00:30'), monday)).toBe('Yesterday');
    expect(formatDayLabel(at('2026-10-24T23:30'), monday)).toBe('Sat, Oct 24');
  });

  it('can be called without a now', () => {
    expect(formatDayLabel(Date.now())).toBe('Today');
  });
});

describe('weekdayDate', () => {
  it('leaves the year out in the same year', () => {
    expect(weekdayDate(at('2026-01-02T12:00'), at('2026-12-31T12:00'))).toBe('Fri, Jan 2');
  });
});

describe('ISO dates', () => {
  it('converts between local midnight and YYYY-MM-DD, on clock-change days too', () => {
    for (const day of ['2026-03-29', '2026-10-25', '2026-01-01', '2028-02-29']) {
      const midnight = fromIsoDate(day);
      expect(new Date(midnight).getHours()).toBe(0);
      expect(toIsoDate(midnight)).toBe(day);
      expect(toIsoDate(midnight + 12 * 3600_000)).toBe(day);
    }
  });
});
