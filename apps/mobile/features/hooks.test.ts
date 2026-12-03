// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PayloadOf } from '@subby/shared';
import { usePoll } from './usePoll';
import { useAsyncAction } from './useAsyncAction';
import { usePayloadForm } from './usePayloadForm';
import { useSingleFlight } from '../components/useSingleFlight';

/** A promise to settle by hand. */
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

afterEach(() => vi.useRealTimers());

// Testing Library unmounts on its own only with the runner's globals on; they're off here.
afterEach(cleanup);

describe('usePoll', () => {
  it('ticks every interval, never two at once, until a tick says stop', async () => {
    vi.useFakeTimers();
    let open = deferred<boolean | void>();
    const tick = vi.fn(() => open.promise);
    renderHook(() => usePoll(true, 1000, tick, vi.fn()));
    expect(tick).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(tick).toHaveBeenCalledTimes(1);
    // A slow tick: no second one while it runs.
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(tick).toHaveBeenCalledTimes(1);
    const first = open;
    open = deferred();
    await act(async () => first.resolve());
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(tick).toHaveBeenCalledTimes(2);
    await act(async () => open.resolve(true)); // stop
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('stops on an error and reports it', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const tick = vi.fn(async () => {
      throw new Error('offline');
    });
    renderHook(() => usePoll(true, 100, tick, onError));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(tick).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(new Error('offline'));
  });

  it('goes on after an error when onError says so', async () => {
    vi.useFakeTimers();
    const tick = vi.fn<() => Promise<boolean | void>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(true);
    const onError = vi.fn(() => true);
    renderHook(() => usePoll(true, 100, tick, onError));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('ignores a tick that finishes after unmounting, or after being turned off', async () => {
    vi.useFakeTimers();
    const slow = deferred<boolean | void>();
    const onError = vi.fn();
    const tick = vi.fn(() => slow.promise);
    const { rerender, unmount } = renderHook(({ on }) => usePoll(on, 100, tick, onError), { initialProps: { on: true } });
    await act(() => vi.advanceTimersByTimeAsync(100));
    rerender({ on: false });
    await act(async () => slow.reject(new Error('late')));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(onError).not.toHaveBeenCalled();
    expect(tick).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('starts over when its key changes, with the latest tick', async () => {
    vi.useFakeTimers();
    const a = vi.fn(async () => {});
    const b = vi.fn(async () => {});
    const { rerender } = renderHook(({ tick, k }) => usePoll(true, 100, tick, vi.fn(), k), { initialProps: { tick: a, k: 1 } });
    await act(() => vi.advanceTimersByTimeAsync(50));
    rerender({ tick: b, k: 2 });
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('does nothing while off', async () => {
    vi.useFakeTimers();
    const tick = vi.fn(async () => {});
    renderHook(() => usePoll(false, 100, tick, vi.fn()));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(tick).not.toHaveBeenCalled();
  });
});

describe('useAsyncAction', () => {
  it('is busy while it runs, ignores a second run meanwhile, and reports success', async () => {
    const { result } = renderHook(() => useAsyncAction());
    const work = deferred();
    let first!: Promise<boolean>;
    act(() => void (first = result.current.run(() => work.promise)));
    expect(result.current.busy).toBe(true);
    const again = vi.fn(async () => {});
    let second!: boolean;
    await act(async () => void (second = await result.current.run(again)));
    expect(second).toBe(false);
    expect(again).not.toHaveBeenCalled();
    await act(async () => work.resolve());
    expect(await first).toBe(true);
    expect(result.current).toMatchObject({ busy: false, error: null });
  });

  it('keeps the error, cleared by the next run, or hands it to onError', async () => {
    const { result } = renderHook(() => useAsyncAction());
    await act(async () => void (await result.current.run(async () => Promise.reject(new Error('No connection')))));
    expect(result.current.error).toBe('No connection');
    await act(async () => void (await result.current.run(async () => {})));
    expect(result.current.error).toBeNull();
    const onError = vi.fn();
    await act(async () => void (await result.current.run(async () => Promise.reject(new Error('alert me')), onError)));
    expect(onError).toHaveBeenCalledWith(new Error('alert me'));
    expect(result.current.error).toBeNull();
  });
});

describe('usePayloadForm', () => {
  it('patches fields and knows whether anything changed', () => {
    const init = vi.fn((): PayloadOf<'feed'> => ({ type: 'feed', method: 'bottle', amountMl: 120 }));
    const { result, rerender } = renderHook(() => usePayloadForm(init));
    rerender();
    expect(init).toHaveBeenCalledTimes(1); // run once
    expect(result.current.changed).toBe(false);
    act(() => result.current.patch({ amountMl: 90 }));
    expect(result.current.payload).toEqual({ type: 'feed', method: 'bottle', amountMl: 90 });
    expect(result.current.changed).toBe(true);
    act(() => result.current.patch({ amountMl: 120 }));
    expect(result.current.changed).toBe(false);
    // An unset field equals a missing one.
    act(() => result.current.patch({ notes: undefined }));
    expect(result.current.changed).toBe(false);
  });
});

describe('useSingleFlight', () => {
  it('drops a second tap while the first is still running, across every handler it wraps', async () => {
    const { result, rerender } = renderHook(() => useSingleFlight());
    const guard = result.current;
    rerender();
    expect(result.current).toBe(guard); // stable across renders
    const work = deferred();
    const log = vi.fn(() => work.promise);
    const start = vi.fn(async () => {});
    const tap = guard(log);
    const first = tap();
    await tap();
    await guard(start)();
    expect(log).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    work.resolve();
    await first;
    await tap();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('lets the next tap through after a failure', async () => {
    const { result } = renderHook(() => useSingleFlight());
    const fails = vi.fn(async () => {
      throw new Error('nope');
    });
    await expect(result.current(fails)()).rejects.toThrow('nope');
    await expect(result.current(fails)()).rejects.toThrow('nope');
    expect(fails).toHaveBeenCalledTimes(2);
  });
});
