import { afterEach, describe, expect, it, vi } from 'vitest';

/** The server's side of the session: each login hands out a new token; `fail` makes getting one throw. */
const server = vi.hoisted(() => ({ logins: 0, asked: 0, fail: null as Error | null }));
class Removed extends Error {}
class IdentityLost extends Error {}
vi.mock('./api', () => ({ isRemoved: (e: unknown) => e instanceof Removed }));
vi.mock('./keystore', () => ({ IdentityLostError: IdentityLost }));
vi.mock('./state', () => {
  let token: string | null = null;
  return {
    syncSettings: () => ({ server: 'https://sync.example.com' }),
    sessionFor: () => ({
      live: async (refused?: string) => {
        server.asked++;
        if (server.fail) throw server.fail;
        if (!token || token === refused) token = `tok${++server.logins}`;
        return { url: 'wss://sync.example.com/v1/live', token };
      },
    }),
  };
});

/** A WebSocket that records how it was opened; the test opens and closes it as the server would. */
class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(
    readonly url: string,
    _protocols?: unknown,
    readonly options?: { headers?: Record<string, string> },
  ) {
    FakeSocket.all.push(this);
  }
  closed = false;
  close() {
    this.closed = true;
  }
}
vi.stubGlobal('WebSocket', FakeSocket);

const { closeLive, openLive } = await import('./live');
const settle = () => new Promise((r) => setTimeout(r, 0));
const last = () => FakeSocket.all.at(-1)!;

describe('the live socket', () => {
  afterEach(() => {
    closeLive();
    FakeSocket.all = [];
    Object.assign(server, { asked: 0, fail: null });
  });

  it('logs in again when the token is refused, and stays live with the new one', async () => {
    await openLive(() => {});
    const stale = last().options?.headers?.authorization;
    last().onopen!();
    last().onclose!({ code: 4401 }); // the session's token expired (7 days) or was revoked
    await settle();
    expect(FakeSocket.all).toHaveLength(2);
    expect(last().url).not.toContain('token=');
    expect(last().options?.headers?.authorization).not.toBe(stale);
    last().onopen!(); // the new token is taken: no more tries
    await settle();
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('sends the token in a header, and keeps doing so after a fresh token refused either way', async () => {
    const before = server.logins;
    await openLive(() => {});
    expect(last().url).not.toContain('token=');
    expect(last().options?.headers?.authorization).toMatch(/^Bearer tok/);
    // Refused: a new login, sent the same way; refused again: once with the token in the URL (an older server), which
    // the server refuses the same way. Then nothing until the next foreground.
    for (const _ of [1, 2, 3]) {
      last().onopen!();
      last().onclose!({ code: 4401 });
      await settle();
    }
    expect(FakeSocket.all.map((w) => w.url.includes('token='))).toEqual([false, false, true]);
    expect(server.logins - before).toBe(1); // one new login (the first token was the session's)
    // The next time, the header again: the server never said it only reads the URL.
    await openLive(() => {});
    expect(last().url).not.toContain('token=');
  });

  it('remembers a server that only reads the token from the URL', async () => {
    vi.useFakeTimers();
    try {
      await openLive(() => {});
      for (const _ of [1, 2]) {
        last().onopen!();
        last().onclose!({ code: 4401 });
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(last().url).toContain('?token=');
      last().onopen!();
      // Still open after a while: this server took the token from the URL.
      await vi.advanceTimersByTimeAsync(10_000);
      last().onclose!({ code: 1006 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(last().url).toContain('?token=');
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't keep retrying on a phone that was removed or lost its identity, but does when offline", async () => {
    vi.useFakeTimers();
    try {
      for (const fail of [new Removed('unknown device'), new IdentityLost('join again')]) {
        server.fail = fail;
        server.asked = 0;
        await openLive(() => {});
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(server.asked).toBe(1);
        closeLive();
      }
      server.fail = new Error('unreachable');
      server.asked = 0;
      await openLive(() => {});
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(server.asked).toBeGreaterThan(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts the backoff afresh after leaving the app, with one retry waiting at a time', async () => {
    vi.useFakeTimers();
    try {
      server.fail = new Error('unreachable');
      await openLive(() => {});
      await vi.advanceTimersByTimeAsync(10 * 60_000); // backed off to 30 s between tries
      closeLive();
      server.asked = 0;
      await openLive(() => {}); // the app is back
      await openLive(() => {}); // and something else asks too, while the first retry waits
      // Both tries, then one retry, 2 s after the second (the backoff starts afresh: not 30 s); the first try's
      // retry, 1 s after it, was replaced.
      await vi.advanceTimersByTimeAsync(1999);
      expect(server.asked).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(server.asked).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('heartbeats', () => {
    const ping = () => last().onmessage!({ data: JSON.stringify({ type: 'ping' }) });

    it("syncs on changes, not on heartbeats", async () => {
      const notify = vi.fn();
      await openLive(notify);
      last().onopen!();
      ping();
      expect(notify).not.toHaveBeenCalled();
      last().onmessage!({ data: JSON.stringify({ type: 'seq', seq: 5 }) });
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it('replaces a socket that went quiet after heartbeats, and syncs once the new one is open', async () => {
      vi.useFakeTimers();
      try {
        const notify = vi.fn();
        await openLive(notify);
        const first = last();
        first.onopen!();
        ping();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(FakeSocket.all).toHaveLength(1); // still within the allowance
        ping();
        await vi.advanceTimersByTimeAsync(80_000);
        expect(first.closed).toBe(true);
        expect(FakeSocket.all).toHaveLength(2);
        expect(notify).not.toHaveBeenCalled();
        last().onopen!();
        expect(notify).toHaveBeenCalledTimes(1); // whatever the dead socket missed
        // The replaced socket may still deliver: it's ignored, and doesn't stop the new one's watch.
        first.onmessage!({ data: JSON.stringify({ type: 'seq', seq: 9 }) });
        first.onmessage!({ data: JSON.stringify({ type: 'ping' }) });
        expect(notify).toHaveBeenCalledTimes(1);
        ping();
        await vi.advanceTimersByTimeAsync(80_000);
        expect(FakeSocket.all).toHaveLength(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('trusts a quiet socket on a server without heartbeats (older)', async () => {
      vi.useFakeTimers();
      try {
        await openLive(() => {});
        last().onopen!();
        last().onmessage!({ data: JSON.stringify({ type: 'seq', seq: 1 }) });
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(FakeSocket.all).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('syncs after reconnecting from a dropped socket', async () => {
      vi.useFakeTimers();
      try {
        const notify = vi.fn();
        await openLive(notify);
        last().onopen!();
        last().onclose!({ code: 1006 });
        await vi.advanceTimersByTimeAsync(2000);
        expect(FakeSocket.all).toHaveLength(2);
        last().onopen!();
        expect(notify).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('opens nothing when the app left while the token was fetched', async () => {
    const opened = openLive(() => {});
    closeLive();
    await opened;
    expect(FakeSocket.all).toHaveLength(0);
  });
});
