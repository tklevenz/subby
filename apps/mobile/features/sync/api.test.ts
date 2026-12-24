import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { identityFromSeed } from '@subby/shared/crypto';

// Photo transfers go through expo/fetch in the app; Node's fetch streams and aborts the same way.
vi.mock('expo/fetch', () => ({ fetch: globalThis.fetch }));

const { SyncCancelled, SyncHttpError, SyncSession, TIMEOUTS, call } = await import('./api');

/** What the test server does with a request it doesn't log in: by path. */
let handle: (req: IncomingMessage, res: ServerResponse) => void = () => {};
let server: Server;
let url = '';
/** Logins so far: each gets a new token (`t<n>`). */
let logins = 0;
const open = new Set<ServerResponse>();

beforeAll(async () => {
  server = createServer((req, res) => {
    open.add(res);
    res.on('close', () => open.delete(res));
    if (req.url === '/v1/auth/challenge') return void res.end(JSON.stringify({ challenge: 'c' }));
    if (req.url === '/v1/auth/verify') return void res.end(JSON.stringify({ token: `t${++logins}`, familyId: 'f', deviceId: 'd' }));
    handle(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  for (const res of open) res.destroy();
  server.close();
});

const defaults = { ...TIMEOUTS };
afterEach(() => {
  Object.assign(TIMEOUTS, defaults);
  for (const res of open) res.destroy();
});

const session = () => new SyncSession(url, '01a1aff5-1af5-7274-9206-34904232e045', identityFromSeed(new Uint8Array(32)));
/**
 * How long the request `start` makes took to settle, and with what. Timed from before it starts: its deadline is set
 * inside, before the first fetch's synchronous setup (which can take 20 ms on a busy CI runner).
 */
async function timed<T>(start: () => Promise<T>) {
  const startedAt = Date.now();
  const outcome = await start().then(
    (value) => ({ value, error: null as unknown }),
    (error: unknown) => ({ value: null, error }),
  );
  return { ...outcome, ms: Date.now() - startedAt };
}

describe('sync requests', () => {
  it('give up on a server that takes the request and never answers, as unreachable (retried)', async () => {
    Object.assign(TIMEOUTS, { baseMs: 200 });
    handle = () => {}; // never answers
    const { error, ms } = await timed(() => call(url, 'GET', '/v1/info'));
    expect(error).toBeInstanceOf(SyncHttpError);
    expect((error as InstanceType<typeof SyncHttpError>).status).toBe(0);
    expect(ms).toBeGreaterThanOrEqual(190);
    expect(ms).toBeLessThan(2000);
  });

  it('give a large upload time for its size, and only that', async () => {
    Object.assign(TIMEOUTS, { baseMs: 200, bytesPerMs: 10 });
    // Answers 400 ms after the whole body arrived: 4 KB at 10 bytes/ms gets 200 + 400 ms.
    handle = (req, res) => {
      req.resume();
      req.on('end', () => setTimeout(() => res.end('{"ok":true}'), 400));
    };
    expect(await call(url, 'POST', '/v1/sync/push', { data: 'x'.repeat(4000) })).toEqual({ ok: true });
    // The same wait for a small one is too long.
    expect((await timed(() => call(url, 'POST', '/v1/sync/push', { data: 'x' }))).error).toBeInstanceOf(SyncHttpError);
    // Never past maxUploadMs, however large.
    Object.assign(TIMEOUTS, { maxUploadMs: 300 });
    expect((await timed(() => call(url, 'POST', '/v1/sync/push', { data: 'x'.repeat(4000) }))).error).toBeInstanceOf(SyncHttpError);
  });

  it('give up on a photo whose body stops coming, after the time its size allows', async () => {
    Object.assign(TIMEOUTS, { baseMs: 200, bytesPerMs: 1 });
    handle = (_req, res) => {
      res.writeHead(200, { 'content-length': '300' });
      res.write(new Uint8Array(10)); // then nothing
    };
    const { error, ms } = await timed(() => session().getBlob('01a1aff5-1af5-7274-9206-349143438004'));
    expect((error as InstanceType<typeof SyncHttpError>).status).toBe(0);
    // The headers arrive at once; then 200 + 300 ms for 300 bytes.
    expect(ms).toBeGreaterThanOrEqual(450);
    expect(ms).toBeLessThan(3000);
  });

  it('still read answers and errors as before', async () => {
    handle = (_req, res) => {
      res.statusCode = 409;
      res.end(JSON.stringify({ message: 'Pull first' }));
    };
    const { error } = await timed(() => session().request('POST', '/v1/keys/rotate', {}));
    expect(error).toMatchObject({ status: 409, message: 'Pull first' });
    handle = (_req, res) => {
      res.statusCode = 502;
      res.end('<html>Bad gateway</html>');
    };
    expect((await timed(() => call(url, 'GET', '/v1/info'))).error).toMatchObject({ status: 502 });
  });

  it('are cancelled with their session: in flight and later, as SyncCancelled (not retried)', async () => {
    handle = () => {}; // never answers
    const s = session();
    const pending = timed(() => s.request('GET', '/v1/families/me/log'));
    setTimeout(() => s.abort(), 100);
    const { error, ms } = await pending;
    expect(error).toBeInstanceOf(SyncCancelled);
    expect(ms).toBeLessThan(1000);
    expect((await timed(() => s.request('GET', '/v1/keys'))).error).toBeInstanceOf(SyncCancelled);
    expect((await timed(() => s.putBlob('01a1aff5-1af5-7274-9206-349143438004', new Uint8Array(5)))).error).toBeInstanceOf(SyncCancelled);
  });
});

describe('logins', () => {
  /** Answers with the token it got; refuses (401) any but the newest login's. */
  const echoNewest = (req: IncomingMessage, res: ServerResponse) => {
    const token = req.headers.authorization?.replace('Bearer ', '');
    const answer = () => {
      if (token !== `t${logins}`) {
        res.statusCode = 401;
        return void res.end(JSON.stringify({ message: 'expired' }));
      }
      res.end(JSON.stringify({ token }));
    };
    // `/slow` answers (refuses) only after the others have been answered and logged in again.
    if (req.url === '/slow') setTimeout(answer, 300);
    else answer();
  };

  it('are shared by the requests that need one at the same time (the first run, live, background setup)', async () => {
    handle = echoNewest;
    const s = session();
    const before = logins;
    const answers = await Promise.all([s.request<{ token: string }>('GET', '/v1/keys'), s.live(), s.request<{ token: string }>('GET', '/v1/families/me/log')]);
    expect(logins - before).toBe(1);
    expect(new Set(answers.map((a) => a.token)).size).toBe(1);
  });

  it('happen once after a 401 that several requests in flight got, not once each', async () => {
    handle = echoNewest;
    const s = session();
    await s.request('GET', '/v1/keys');
    logins++; // the server forgot the token (revoked, or 7 days passed): every request with it gets a 401
    const before = logins;
    const answers = await Promise.all([...[1, 2, 3].map(() => s.request<{ token: string }>('GET', '/v1/keys')), s.request<{ token: string }>('GET', '/slow')]);
    expect(logins - before).toBe(1); // the slow one's 401 came after the new login: it uses that
    expect(answers).toHaveLength(4);
    expect(answers.every((a) => a.token === `t${logins}`)).toBe(true);
  });

  it('happen again for live only while the refused token is still the session\'s', async () => {
    handle = echoNewest;
    const s = session();
    const { token: first } = await s.live();
    const before = logins;
    const { token: second } = await s.live(first);
    expect([second !== first, logins - before]).toEqual([true, 1]);
    expect((await s.live(first)).token).toBe(second); // another caller already logged in again
    expect(logins - before).toBe(1);
  });
});
