// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOUR_MS } from '@subby/shared';
import { setLocale } from '@subby/shared/i18n';
import { clearDb } from '../test/memoryDb';

vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
vi.mock('expo-localization', () => ({ getLocales: () => [], getCalendars: () => [] }));
vi.mock('../features/photos', () => ({ deletePhoto: () => {} }));

const { db } = await import('../db/client');
const { useChildStore } = await import('./useChildStore');
const { useLogStore } = await import('./useLogStore');
const { useSettingsStore } = await import('./useSettingsStore');
const { useLogQuery } = await import('./queries');
const { useActiveChild } = await import('./useActiveChild');
const { useFormatTime, useNow } = await import('./timeHelpers');
const { useSleepOverlap, useSleepOverlaps } = await import('../features/sleepOverlap');

setLocale('en');
const NOW = new Date('2026-11-28T12:00:00+01:00').getTime();
const store = () => useLogStore.getState();

async function child(name: string, birthDate = '2026-05-01') {
  const c = await useChildStore.getState().addChild({ name, birthDate });
  await store().loadLogs(c.id);
  return c;
}

beforeEach(() => {
  clearDb(db as never);
  useChildStore.setState({ children: [] });
  useLogStore.setState({ activeChildId: null, logs: [], loadedSince: 0, revision: 0 });
  useSettingsStore.setState({ activeChildId: null, clock: '24h' });
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

// Testing Library unmounts on its own only with the runner's globals on; they're off here.
afterEach(cleanup);

describe('useLogQuery', () => {
  it("reads the active child's entries, and again after every write, also outside the loaded window", async () => {
    await child('Ada');
    const old = await store().addLog({ type: 'diaper', condition: 'wet' }, { startedAt: NOW - 60 * 24 * HOUR_MS });
    const { result } = renderHook(() => useLogQuery({ types: ['diaper'] }));
    expect(result.current).toBeNull(); // loading
    await waitFor(() => expect(result.current?.map((l) => l.id)).toEqual([old.id]));

    // An edit to an entry the store doesn't hold in memory still re-reads.
    await act(() => store().updateLog(old.id, { payload: { condition: 'dirty' } as never }));
    await waitFor(() => expect(result.current?.[0]?.payload).toMatchObject({ condition: 'dirty' }));
    await act(() => store().addLog({ type: 'diaper', condition: 'both' }));
    await waitFor(() => expect(result.current).toHaveLength(2));
  });

  it("never shows another child's entries while the new ones load", async () => {
    const ada = await child('Ada');
    await store().addLog({ type: 'sleep' }, { startedAt: NOW - HOUR_MS, endedAt: NOW });
    const bo = await child('Bo');
    await store().loadLogs(ada.id);
    // Every render, with the child it was for: the moment after a switch must not show the last child's entries.
    const renders: { child: string | null; rows: string[] | null }[] = [];
    const { result } = renderHook(() => {
      const rows = useLogQuery({ from: NOW - 2 * HOUR_MS });
      renders.push({ child: useLogStore.getState().activeChildId, rows: rows?.map((l) => l.childId) ?? null });
      return rows;
    });
    await waitFor(() => expect(result.current).toHaveLength(1));
    await act(() => store().loadLogs(bo.id));
    await waitFor(() => expect(result.current).toEqual([]));
    const afterSwitch = renders.filter((r) => r.child === bo.id);
    expect(afterSwitch.length).toBeGreaterThan(0);
    expect(afterSwitch.every((r) => r.rows === null || r.rows.every((c) => c === bo.id))).toBe(true);
  });

  it('reads nothing without a child', () => {
    const { result } = renderHook(() => useLogQuery({}));
    expect(result.current).toBeNull();
  });
});

describe('useActiveChild', () => {
  it('is the chosen child, else the first, and follows changes', async () => {
    const ada = await child('Ada', '2025-01-01');
    const bo = await child('Bo', '2026-01-01');
    const { result } = renderHook(() => useActiveChild());
    expect(result.current?.id).toBe(ada.id);
    act(() => void useSettingsStore.setState({ activeChildId: bo.id }));
    expect(result.current?.id).toBe(bo.id);
    act(() => void useSettingsStore.setState({ activeChildId: 'deleted-elsewhere' }));
    expect(result.current?.id).toBe(ada.id);
  });
});

describe('time hooks', () => {
  it('useNow re-renders with the time every interval, and stops on unmount', async () => {
    vi.useFakeTimers({ now: NOW });
    const { result, unmount } = renderHook(() => useNow(1000));
    expect(result.current).toBe(NOW);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(result.current).toBe(NOW + 3000);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("useFormatTime follows the clock setting", () => {
    const { result } = renderHook(() => useFormatTime());
    const evening = new Date('2026-11-28T19:05:00+01:00').getTime();
    expect(result.current(evening)).toBe('19:05');
    act(() => void useSettingsStore.setState({ clock: '12h' }));
    expect(result.current(evening)).toMatch(/^0?7:05\sPM$/);
  });
});

describe('sleep overlap', () => {
  it('names the sleep a new one would overlap, today by its time, other days with the day', async () => {
    await child('Ada');
    await store().addLog({ type: 'sleep' }, { startedAt: NOW - 3 * HOUR_MS, endedAt: NOW - HOUR_MS });
    const { result, rerender } = renderHook(({ start, end }) => useSleepOverlap(true, start, end), {
      initialProps: { start: NOW - 2 * HOUR_MS, end: NOW as number | null },
    });
    await waitFor(() => expect(result.current).toContain('09:00'));
    expect(result.current).toContain('11:00');
    // Touching ends don't overlap.
    rerender({ start: NOW - HOUR_MS, end: NOW });
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('finds a running sleep from long ago, and not the entry being edited', async () => {
    await child('Ada');
    const forgotten = await store().startTimer({ type: 'sleep' }, NOW - 3 * 24 * HOUR_MS);
    const { result, rerender } = renderHook(({ exclude }) => useSleepOverlap(true, NOW - HOUR_MS, NOW, exclude), {
      initialProps: { exclude: undefined as string | undefined },
    });
    await waitFor(() => expect(result.current).toMatch(/Wed/));
    rerender({ exclude: forgotten.id });
    expect(result.current).toBeNull();
  });

  it('checks only when asked, and tells the timer apart from the saved span', async () => {
    await child('Ada');
    await store().addLog({ type: 'sleep' }, { startedAt: NOW + HOUR_MS, endedAt: NOW + 2 * HOUR_MS });
    const off = renderHook(() => useSleepOverlap(false, NOW, NOW + 3 * HOUR_MS));
    expect(off.result.current).toBeNull();

    const { result, rerender } = renderHook(({ end }) => useSleepOverlaps(true, NOW - HOUR_MS, end), { initialProps: { end: NOW as number | null } });
    // Saving 10:00–11:00 overlaps nothing; a timer from 10:00 would run into the later sleep.
    await waitFor(() => expect(result.current.timer).not.toBeNull());
    expect(result.current.save).toBeNull();
    expect(result.current.shown).toBeNull();
    rerender({ end: null });
    expect(result.current.shown).toBe(result.current.timer);
    const none = renderHook(() => useSleepOverlaps(false, NOW, null));
    expect(none.result.current).toEqual({ save: null, timer: null, shown: null });
  });
});
