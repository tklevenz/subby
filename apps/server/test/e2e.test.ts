import { createVerify, generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createServer as createHttp2Server, type Http2Server } from 'node:http2';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RECOVERY_SIGNER, fromBase64, newRecoveryWords, recoveryIdentity, toBase64 } from '@subby/shared/crypto';
import { WebSocket as WsClient } from 'ws';
import { OPEN_BODY_LIMIT } from '../src/common/bodyGate';
import { MAX_CLOCK_AHEAD_MS, openRecord, type EntitlementResponse, type FamilyFullResponse, type PullResponse, type PurchaseInUseResponse } from '@subby/shared/sync';
import { createApp } from '../src/app';
import { BlobsService } from '../src/blobs/blobs';
import { PushService } from '../src/push/push';
import { Housekeeping } from '../src/common/housekeeping';
import { Metrics } from '../src/common/metrics';
import { AdminError, runAdmin } from '../src/admin';
import { DB } from '../src/db/db';
import { FamiliesService } from '../src/families/families.service';
import { PurchasesService } from '../src/purchases/purchases';
import { Entitlements } from '../src/sync/entitlements';
import { HttpError, TestClient } from './client';
import { appleTestSigner } from './appleCerts';

/**
 * End-to-end: the real server on a throwaway Postgres database, driven by simulated apps.
 * Needs the dev database: `pnpm --filter @subby/server db:up`. Skipped (loudly) when it isn't running.
 */
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://subby:subby@localhost:54329/subby';
const dbName = `kl_test_${randomUUID().replace(/-/g, '')}`;
const blobDir = mkdtempSync(join(tmpdir(), 'kl-blobs-'));
const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {}, connect_timeout: 3 });
const reachable = await admin`select 1`.then(
  () => true,
  () => false,
);
if (!reachable) console.warn('\n⚠ Server e2e tests SKIPPED: no Postgres. Run `pnpm --filter @subby/server db:up`.\n');

const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const expectStatus = async (promise: Promise<unknown>, status: number) => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HttpError);
  expect((error as HttpError).status).toBe(status);
};

describe.skipIf(!reachable)('sync server', () => {
  let app: Awaited<ReturnType<typeof createApp>>;
  let url = '';
  let db: postgres.Sql;

  /**
   * A stand-in for Google: trades a JWT signed with the service-account key for an access token, and records FCM
   * messages sent with it; tokens containing "gone" are unregistered (404).
   */
  const pushed: { to: string; data: unknown; notification?: unknown }[] = [];
  const fcmKey = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  let pushServer: Server;
  let pushUrl = '';

  /**
   * A stand-in for APNs (cleartext HTTP/2), production and sandbox: checks the ES256 provider token and records
   * background pushes. Tokens containing "sandbox" are only known in the sandbox, "gone" ones are unregistered (410).
   */
  const apnsKey = generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const apnsPushed: { to: string; sandbox: boolean; headers: Record<string, unknown>; body: unknown }[] = [];
  const apnsServers: Http2Server[] = [];
  const fakeApns = async (sandbox: boolean) => {
    const server = createHttp2Server((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        const [head, claims, sig] = String(req.headers.authorization ?? '').replace(/^bearer /, '').split('.');
        const valid =
          Boolean(sig) &&
          createVerify('SHA256').update(`${head}.${claims}`).verify({ key: apnsKey.publicKey, dsaEncoding: 'ieee-p1363' }, sig!, 'base64url') &&
          (JSON.parse(Buffer.from(claims!, 'base64url').toString()) as { iss: string }).iss === 'TEAM123456' &&
          (JSON.parse(Buffer.from(head!, 'base64url').toString()) as { kid: string }).kid === 'KEY1234567';
        const token = decodeURIComponent(req.url.replace('/3/device/', ''));
        const answer = (status: number, reason?: string) => {
          res.statusCode = status;
          res.end(reason ? JSON.stringify({ reason }) : '');
        };
        if (!valid) return answer(403, 'InvalidProviderToken');
        if (token.includes('sandbox') !== sandbox) return answer(400, 'BadDeviceToken');
        apnsPushed.push({ to: token, sandbox, headers: { ...req.headers }, body: JSON.parse(raw) });
        if (token.includes('gone')) return answer(410, 'Unregistered');
        answer(200);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    apnsServers.push(server);
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };

  beforeAll(async () => {
    pushServer = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        if (req.url === '/token') {
          const [head, claims, sig] = new URLSearchParams(raw).get('assertion')!.split('.');
          const valid = createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(fcmKey.publicKey, sig!, 'base64url');
          const { scope } = JSON.parse(Buffer.from(claims!, 'base64url').toString()) as { scope: string };
          res.statusCode = valid && scope.includes('firebase.messaging') ? 200 : 401;
          res.end(JSON.stringify({ access_token: 'fcm-access', expires_in: 3600 }));
          return;
        }
        if (req.headers.authorization !== 'Bearer fcm-access') {
          res.statusCode = 401;
          res.end();
          return;
        }
        const { message } = JSON.parse(raw) as { message: { token: string; data: unknown; notification?: unknown } };
        pushed.push({ to: message.token, data: message.data, notification: message.notification });
        res.statusCode = message.token.includes('gone') ? 404 : 200;
        res.end(JSON.stringify(message.token.includes('gone') ? { error: { status: 'NOT_FOUND' } } : { name: randomUUID() }));
      });
    });
    await new Promise<void>((resolve) => pushServer.listen(0, '127.0.0.1', resolve));
    const apnsUrl = await fakeApns(false);
    const apnsSandboxUrl = await fakeApns(true);
    const address = pushServer.address() as { port: number };
    pushUrl = `http://127.0.0.1:${address.port}`;
    await admin.unsafe(`create database ${dbName}`);
    const dbUrl = ADMIN_URL.replace(/\/[^/]+$/, `/${dbName}`);
    db = postgres(dbUrl, { max: 1, onnotice: () => {} });
    app = await createApp({
      databaseUrl: dbUrl,
      port: 0,
      mode: 'self',
      migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
      blobs: { kind: 'disk', dir: blobDir },
      // Every simulated phone comes from 127.0.0.1; the limits have their own tests.
      rateLimit: false,
      trustProxy: false,
      stores: { google: null, apple: null, test: false },
      push: {
        kind: 'fcm',
        projectId: 'subby-test',
        clientEmail: 'push@subby-test.iam.gserviceaccount.com',
        privateKey: fcmKey.privateKey,
        tokenUri: `${pushUrl}/token`,
        sendUrl: `${pushUrl}/send`,
      },
      apns: { keyId: 'KEY1234567', teamId: 'TEAM123456', privateKey: apnsKey.privateKey, topic: 'baby.subby.app', url: apnsUrl, sandboxUrl: apnsSandboxUrl },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = await app.getUrl();
    url = url.replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    pushServer?.close();
    for (const s of apnsServers) s.close();
    await app?.close();
    await db?.end();
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.end();
    rmSync(blobDir, { recursive: true, force: true });
  });

  /** A family with two paired phones, as most tests need. */
  async function pairedFamily(server = url) {
    const a = new TestClient(server);
    await a.createFamily();
    const b = new TestClient(server);
    const { qr, secret } = await a.invite();
    const codeB = await b.claim(qr);
    const { code: codeA, approve } = await a.reviewClaim(qr.i, secret);
    expect(codeA).toBe(codeB);
    expect(await b.finishJoin(qr)).toBe(false);
    await approve();
    expect(await b.finishJoin(qr)).toBe(true);
    return { a, b };
  }

  it('reports health for the uptime monitor', async () => {
    const res = await fetch(`${url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, db: true, blobs: true });
  });

  it('counts requests per route and outcome, without ids, for monitor.sh', async () => {
    const { a, b } = await pairedFamily();
    await a.push([a.seal('log', randomUUID(), { n: 1 })]);
    await fetch(`${url}/v1/blobs/${randomUUID()}`); // 401
    await fetch(`${url}/wp-login.php?user=${a.deviceId}`); // no such route
    const metrics = app.get(Metrics);
    const server = await metrics.listen(0);
    try {
      const { port, address } = server.address() as { port: number; address: string };
      expect(address).toBe('127.0.0.1');
      const text = await (await fetch(`http://127.0.0.1:${port}/metrics?totals=1`)).text();
      const value = (name: string) => Number(text.match(new RegExp(`^${name.replace(/[{}]/g, '\\$&')} (\\d+)$`, 'm'))?.[1]);
      expect(value('subby_requests{route="POST /v1/sync/push"}')).toBeGreaterThanOrEqual(1);
      expect(value('subby_requests_4xx{route="GET /v1/blobs/:id"}')).toBeGreaterThanOrEqual(1);
      expect(value('subby_requests{route="unmatched"}')).toBeGreaterThanOrEqual(1);
      expect(value('subby_requests_5xx_total')).toBe(0);
      expect(value('subby_families')).toBeGreaterThanOrEqual(1);
      expect(value('subby_devices{access="free"}')).toBeGreaterThanOrEqual(2);
      for (const id of [a.familyId, a.deviceId, b.deviceId]) expect(text).not.toContain(id);
      expect(text).not.toMatch(/127\.0\.0\.1|wp-login/);
      expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    } finally {
      server.close();
    }
  });

  it('creates a family and logs in', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    expect(a.state!.members.has(a.deviceId)).toBe(true);
    expect(a.familyKeys.get(1)).toHaveLength(32);
  });

  it('rejects logins with the wrong key and requests without a token', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const impostor = new TestClient(url);
    impostor.deviceId = a.deviceId;
    await expectStatus(impostor.login(), 401);
    await expectStatus(new TestClient(url).request('GET', '/v1/sync/pull'), 401);
  });

  it('pairs a second phone by QR code and syncs both ways', async () => {
    const { a, b } = await pairedFamily();
    expect(b.familyKeys.get(1)).toEqual(a.familyKeys.get(1));

    const childId = randomUUID();
    await a.push([a.seal('child', childId, { name: 'Sam' })]);
    const logId = randomUUID();
    await b.push([b.seal('log', logId, { logType: 'diaper', payload: { type: 'diaper', condition: 'wet' } })]);

    expect((await b.pull()).map((r) => r.body)).toContainEqual({ name: 'Sam' });
    expect((await a.pull()).map((r) => r.record.id)).toEqual([childId, logId]);
  });

  it('a mismatched pairing code means a tampered claim', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const { qr, secret } = await a.invite();
    const b = new TestClient(url);
    await b.claim(qr);
    // A server swapping in its own keys can't produce a valid MAC without the QR secret.
    const [{ claimant }] = await db`select claimant from invites where id = ${qr.i}`;
    await db`update invites set claimant = ${db.json({ ...claimant, boxKey: toBase64(new Uint8Array(32)) })} where id = ${qr.i}`;
    await expect(a.reviewClaim(qr.i, secret)).rejects.toThrow('tampered');
  });

  it('an invite can be claimed once, and only with the QR secret', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const { qr } = await a.invite();
    await expectStatus(new TestClient(url).claim({ ...qr, k: toBase64(new Uint8Array(32)) }), 404);
    await new TestClient(url).claim(qr);
    await expectStatus(new TestClient(url).claim(qr), 409);

    // Two phones claiming at the same moment: exactly one wins.
    const second = await a.invite();
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => new TestClient(url).claim(second.qr)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('rejects malformed paging parameters', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    for (const q of ['since=-1', 'since=abc', 'limit=-1', 'limit=0.5', 'since=1e3']) await expectStatus(a.request('GET', `/v1/sync/pull?${q}`), 400);
    await expectStatus(a.request('GET', '/v1/families/me/log?since=-2'), 400);
    await expectStatus(a.request('GET', '/v1/families/me/log?since=9999999999'), 400);
  });

  it('rejects malformed base64 and oversized fields with 400, not 500', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const { challenge } = await a.request<{ challenge: string }>('POST', '/v1/auth/challenge', { deviceId: a.deviceId }, '');
    await expectStatus(a.request('POST', '/v1/auth/verify', { challenge, signature: 'a' }, ''), 400);
    await expectStatus(a.request('POST', '/v1/auth/verify', { challenge, signature: 'a'.repeat(5000) }, ''), 400);
    await expectStatus(a.request('POST', '/v1/keys/grant', { recipient: 'recovery', keys: [{ epoch: 2 ** 40, sealed: 'AAAA' }] }), 400);
    expect(await a.request('GET', '/v1/sync/pull?since=0&limit=0')).toMatchObject({ records: [] });
  });

  it('cleans up expired sessions and old invites', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    await a.invite();
    const day = 24 * 3_600_000;
    // Sessions last a week; invites ten minutes plus a day's grace.
    const { sessions, invites } = await app.get(Housekeeping).run(Date.now() + 8 * day);
    expect(sessions).toBeGreaterThan(0);
    expect(invites).toBeGreaterThan(0);
    await expectStatus(a.request('GET', '/v1/sync/pull'), 401);
  });

  it('keeps the newest version and reports stale pushes', async () => {
    const { a, b } = await pairedFamily();
    const id = randomUUID();
    await a.push([a.seal('log', id, { v: 'old' }, { updatedAt: 1000 })]);
    const newer = await b.push([b.seal('log', id, { v: 'new' }, { updatedAt: 2000 })]);
    expect(newer.accepted).toEqual([id]);
    const older = await a.push([a.seal('log', id, { v: 'older' }, { updatedAt: 1500 })]);
    expect(older.stale).toEqual([id]);
    // The winning version comes back with the answer, so a phone needn't pull everything again.
    expect(older.newer.map((r) => r.updatedAt)).toEqual([2000]);
    expect(openRecord(a.familyKeys, older.newer[0])).toEqual({ v: 'new' });
    const pulled = await a.pull();
    expect(pulled.filter((p) => p.record.id === id).at(-1)!.body).toEqual({ v: 'new' });
  });

  it("refuses edits dated far ahead (a phone's clock running fast) and tells phones its own time", async () => {
    const { a, b } = await pairedFamily();
    const id = randomUUID();
    const now = Date.now();
    await a.push([a.seal('log', id, { v: 'right' }, { updatedAt: now })]);
    // A year ahead: it would beat every later edit, so it's refused like a stale one and stays on that phone.
    const ahead = await b.push([b.seal('log', id, { v: 'ahead' }, { updatedAt: now + 365 * 24 * 3_600_000 })]);
    expect(ahead).toMatchObject({ accepted: [], stale: [id] });
    expect(openRecord(b.familyKeys, ahead.newer[0]!)).toEqual({ v: 'right' });
    // A new record dated ahead is refused too; a few hours ahead still syncs.
    const fresh = randomUUID();
    expect((await b.push([b.seal('log', fresh, { v: 'x' }, { updatedAt: now + MAX_CLOCK_AHEAD_MS + 60_000 })])).stale).toEqual([fresh]);
    expect((await b.push([b.seal('log', fresh, { v: 'x' }, { updatedAt: now + 3 * 3_600_000 })])).accepted).toEqual([fresh]);
    // Fixed: dated now, it goes through.
    expect((await b.push([b.seal('log', id, { v: 'fixed' }, { updatedAt: Date.now() + 1 })])).accepted).toEqual([id]);

    const before = Date.now();
    const page = await a.request<PullResponse>('GET', '/v1/sync/pull?since=0');
    expect(page.time).toBeGreaterThanOrEqual(before);
    expect(page.time).toBeLessThanOrEqual(Date.now());
  });

  it('deletes data on the server: tombstones carry only a sealed empty body', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const id = randomUUID();
    await a.push([a.seal('log', id, { secret: 'note text' })]);
    await a.push([a.seal('log', id, null, { deleted: true })]);
    const [row] = await db`select data, deleted from records where id = ${id}`;
    expect(row.deleted).toBe(true);
    expect(fromBase64(row.data).length).toBeLessThan(64);
  });

  it("the server can't delete on its own: unsealed tombstones are refused", async () => {
    const { a, b } = await pairedFamily();
    const id = randomUUID();
    await a.push([a.seal('log', id, { keep: 'me' }, { updatedAt: 1000 })]);
    expect((await b.pull()).map((p) => p.record.id)).toContain(id);
    // The server turns it into a newer tombstone without data (it has no key to seal one).
    await db`update records set deleted = true, data = null, updated_at = 2000, seq = seq + 100 where id = ${id}`;
    await db`update families set seq = seq + 100 where id = ${a.familyId}`;
    expect(await b.pull()).toEqual([]);
    expect(b.rejected).toContain(id);
    // Older apps still push tombstones without data; the server takes them, phones ignore them.
    const legacy = { ...a.seal('log', randomUUID(), null, { deleted: true }), data: null };
    expect((await a.push([legacy])).accepted).toEqual([legacy.id]);
  });

  it("a removed phone can't write under its old key, even with the server's help", async () => {
    const { a, b } = await pairedFamily();
    await a.push([a.seal('log', randomUUID(), { before: 'removal' })]);
    const oldKey = b.seal('log', randomUUID(), { forged: true });
    await a.removeDevice(b.deviceId);
    const closed = a.state!.closedAt.get(1)!;
    expect(closed).toBe(a.lastSeq);

    // The server refuses it (b is out)...
    await expectStatus(b.push([oldKey]), 401);
    // ...but a hostile server stores it anyway, after the seq the log closed epoch 1 at.
    await db`insert into records (family_id, id, kind, epoch, updated_at, device_id, deleted, data, seq)
      values (${a.familyId}, ${oldKey.id}, 'log', 1, ${oldKey.updatedAt}, ${oldKey.deviceId}, false, ${oldKey.data}, ${closed + 5})`;
    await db`update families set seq = ${closed + 5} where id = ${a.familyId}`;
    expect((await a.pull()).map((p) => p.record.id)).not.toContain(oldKey.id);
    expect(a.rejected).toContain(oldKey.id);
  });

  it("a phone that pulled past an old epoch's end takes nothing new in it, even after a claimed restore", async () => {
    const { a, b } = await pairedFamily();
    await a.push([a.seal('log', randomUUID(), { before: 'removal' })]);
    const forged = b.seal('log', randomUUID(), { forged: true });
    await a.removeDevice(b.deviceId);
    await a.pull();
    expect(a.pulledEpochs).toBe(1);
    // A hostile server claims a restore at a seq far past its own, starts a over, and serves b's old-key record
    // low enough to pass both the log's close and the floor.
    await db`insert into records (family_id, id, kind, epoch, updated_at, device_id, deleted, data, seq)
      values (${a.familyId}, ${forged.id}, 'log', 1, ${forged.updatedAt}, ${forged.deviceId}, false, ${forged.data}, 1)`;
    await db`update families set restore_gen = restore_gen + 1, restored_seq = 999999999 where id = ${a.familyId}`;
    const pulled = await a.pull();
    expect(a.resynced).toBe(true);
    expect(a.floors.at(-1)!.seq).toBeLessThan(999999999);
    expect(pulled.map((p) => p.record.id)).not.toContain(forged.id);
    expect(a.rejected).toContain(forged.id);
  });

  it('notes an old epoch pulled to its end before the first pull after the rotation (a fake restore then)', async () => {
    const { a, b } = await pairedFamily();
    await a.push([a.seal('log', randomUUID(), { before: 'removal' })]);
    const forged = b.seal('log', randomUUID(), { forged: true });
    await a.removeDevice(b.deviceId);
    // No pull since the rotation: the very next answer claims a restore and serves b's old-key record low.
    await db`insert into records (family_id, id, kind, epoch, updated_at, device_id, deleted, data, seq)
      values (${a.familyId}, ${forged.id}, 'log', 1, ${forged.updatedAt}, ${forged.deviceId}, false, ${forged.data}, 1)`;
    await db`update families set restore_gen = restore_gen + 1, restored_seq = 1 where id = ${a.familyId}`;
    const pulled = await a.pull();
    expect(a.resynced).toBe(true);
    expect(pulled.map((p) => p.record.id)).not.toContain(forged.id);
  });

  it('a rotation closes the old epochs only at the latest seq', async () => {
    const { a, b } = await pairedFamily();
    await a.pull();
    // Another phone pushes after a pulled: an entry claiming a's seq would hide b's record, so the server refuses it.
    await b.push([b.seal('log', randomUUID(), { late: true })]);
    const { appendEntry, newSymmetricKey, seal } = await import('@subby/shared/crypto');
    const key = newSymmetricKey();
    const entry = appendEntry(a.state, a.log.length, { id: a.deviceId, keys: a.identity }, {
      type: 'epoch',
      deviceId: a.deviceId,
      familyKey: { epoch: 2, key },
      closedSeq: a.lastSeq,
    }, Date.now());
    const sealed = Object.fromEntries([...a.state!.members].map(([id, m]) => [id, toBase64(seal(m.boxKey, key))]));
    await expectStatus(a.request('POST', '/v1/keys/rotate', { entry, sealed }), 409);
    // rotate() pulls first, so it closes at the latest seq and b's record stays valid.
    await a.rotate();
    expect(a.state!.closedAt.get(1)).toBe(a.lastSeq);
    await b.refresh();
    b.lastSeq = 0;
    expect((await b.pull()).some((p) => (p.body as { late?: boolean } | null)?.late)).toBe(true);
    expect(b.rejected).toEqual([]);
  });

  it('pages through long histories', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const records = Array.from({ length: 450 }, (_, i) => a.seal('log', randomUUID(), { i }));
    await a.push(records);
    const b = new TestClient(url);
    Object.assign(b, { deviceId: a.deviceId, identity: a.identity, token: a.token, familyKeys: a.familyKeys, state: a.state });
    expect(await b.pull()).toHaveLength(450);
  });

  it('only accepts records written as the calling device, with the current key', async () => {
    const { a, b } = await pairedFamily();
    const forged = { ...b.seal('log', randomUUID(), {}), deviceId: a.deviceId };
    await expectStatus(b.push([forged]), 403);
    await expectStatus(a.push([{ ...a.seal('log', randomUUID(), {}), epoch: 7 }]), 400);
    // `moved` (apps that could move a family to another server) is no kind any more.
    await expectStatus(a.push([{ ...a.seal('log', randomUUID(), {}), kind: 'moved' as never }]), 400);
  });

  it('removing a device locks it out and rotates the key', async () => {
    const { a, b } = await pairedFamily();
    const live = await b.live();
    await a.removeDevice(b.deviceId);
    await until(() => live.closeCode() === 4401);

    await expectStatus(b.pull(), 401);
    await expectStatus(b.login(), 404);
    expect(a.currentEpoch).toBe(2);
    // New data is under epoch 2, which b never received.
    await a.push([a.seal('log', randomUUID(), { after: 'removal' })]);
    const [row] = await db`select epoch from records where family_id = ${a.familyId} order by seq desc limit 1`;
    expect(row.epoch).toBe(2);
    // The server refuses a rotation that leaves out or adds anyone, and epochs without their keys.
    const { appendEntry, newSymmetricKey } = await import('@subby/shared/crypto');
    await a.pull();
    const entry = appendEntry(a.state, a.log.length, { id: a.deviceId, keys: a.identity }, {
      type: 'epoch',
      deviceId: a.deviceId,
      familyKey: { epoch: 3, key: newSymmetricKey() },
      closedSeq: a.lastSeq,
    }, Date.now());
    await expectStatus(a.request('POST', '/v1/keys/rotate', { entry, sealed: {} }), 400);
    await expectStatus(a.request('POST', '/v1/families/me/log', { entry }), 400);
  });

  it("a phone removed between challenge and verify doesn't get a session", async () => {
    const { a, b } = await pairedFamily();
    const { challenge } = await b.request<{ challenge: string }>('POST', '/v1/auth/challenge', { deviceId: b.deviceId }, '');
    await a.removeDevice(b.deviceId);
    const { authMessage } = await import('@subby/shared/sync');
    const { sign } = await import('@subby/shared/crypto');
    await expectStatus(b.request('POST', '/v1/auth/verify', { challenge, signature: toBase64(sign(b.identity, authMessage(challenge))) }, ''), 401);
    const [{ n }] = await db`select count(*)::int as n from sessions where device_id = ${b.deviceId}`;
    expect(n).toBe(0);
  });

  it('a rotation must say where it closes the old epochs', async () => {
    const { a } = await pairedFamily();
    await a.pull();
    const { appendEntry, newSymmetricKey, seal } = await import('@subby/shared/crypto');
    const key = newSymmetricKey();
    const entry = appendEntry(a.state, a.log.length, { id: a.deviceId, keys: a.identity }, { type: 'epoch', deviceId: a.deviceId, familyKey: { epoch: 2, key } }, Date.now());
    const sealed = Object.fromEntries([...a.state!.members].map(([id, m]) => [id, toBase64(seal(m.boxKey, key))]));
    await expectStatus(a.request('POST', '/v1/keys/rotate', { entry, sealed }), 409);
  });

  it("phones refuse family keys the server made up or swapped", async () => {
    const { a, b } = await pairedFamily();
    const { newSymmetricKey, seal } = await import('@subby/shared/crypto');
    const fake = () => toBase64(seal(b.identity.box.publicKey, newSymmetricKey()));

    // A new epoch, but the server hands b its own key instead of the one a sealed.
    await a.rotate();
    await db`update family_keys set sealed = ${fake()} where family_id = ${a.familyId} and recipient = ${b.deviceId} and epoch = 2`;
    await expect(b.refresh()).rejects.toThrow('not the one the family made');

    // An epoch no device ever started.
    const c = (await pairedFamily()).b;
    await db`update families set current_epoch = 2 where id = ${c.familyId}`;
    await db`insert into family_keys (family_id, epoch, recipient, sealed) values (${c.familyId}, 2, ${c.deviceId}, ${toBase64(seal(c.identity.box.publicKey, newSymmetricKey()))})`;
    await expect(c.refresh()).rejects.toThrow('no key for epoch 2');
    expect(c.currentEpoch).toBe(1);
  });

  it('phones give back device log entries the server lost, and never accept the shorter log', async () => {
    const { a, b } = await pairedFamily();
    await a.rotate();
    await b.refresh();
    expect(b.currentEpoch).toBe(2);
    // The server loses the epoch entry (or drops it, hoping b goes back to the old key): b puts it back.
    await db`delete from device_log where family_id = ${a.familyId} and index = ${a.log.length - 1}`;
    await db`update families set current_epoch = 1, restore_gen = restore_gen + 1, log_restorable = true where id = ${a.familyId}`;
    await b.refresh();
    expect(b.currentEpoch).toBe(2);
    expect((await db`select current_epoch from families where id = ${a.familyId}`)[0]!.current_epoch).toBe(2);
    // A server that won't take it back can't make b use the shorter log either.
    await db`delete from device_log where family_id = ${a.familyId} and index = ${a.log.length - 1}`;
    const restore = b.request.bind(b);
    b.request = (async (method: string, path: string, body?: unknown) =>
      path.endsWith('/log/restore') ? Promise.reject(new HttpError(500, 'no')) : restore(method, path, body)) as typeof b.request;
    await expect(b.refresh()).rejects.toThrow();
    b.request = restore;
  });

  it("restored entries must continue the server's log and be signed, and only after a restore", async () => {
    const { a, b } = await pairedFamily();
    await a.rotate();
    const epoch = a.log.at(-1)!;
    // Not continuing the log (the server already has it), forged, or a new family's first entry.
    await expectStatus(b.request('POST', '/v1/families/me/log/restore', { entries: [epoch] }), 409);
    await db`update families set restore_gen = restore_gen + 1, log_restorable = true where id = ${a.familyId}`;
    await expectStatus(b.request('POST', '/v1/families/me/log/restore', { entries: [epoch] }), 400);
    await db`delete from device_log where family_id = ${a.familyId} and index = ${epoch.index}`;
    await expectStatus(b.request('POST', '/v1/families/me/log/restore', { entries: [{ ...epoch, closedSeq: 99 }] }), 400);
    await expectStatus(b.request('POST', '/v1/families/me/log/restore', { entries: [a.log[0]] }), 400);
    await b.request('POST', '/v1/families/me/log/restore', { entries: [epoch] });
  });

  it('a server restored from a backup gets back from the phones what it lost', async () => {
    const { a, b } = await pairedFamily();
    const before = a.seal('log', randomUUID(), { before: 'backup' });
    await a.push([before]);
    await b.refresh();
    await b.pull();

    // The nightly backup.
    const tables = ['devices', 'device_log', 'family_keys', 'sessions', 'invites', 'blobs', 'push_tokens', 'records', 'purchases'];
    const backup: Record<string, Record<string, unknown>[]> = { families: [...(await db`select * from families where id = ${a.familyId}`)] };
    for (const t of tables) backup[t] = [...(await db`select * from ${db(t)} where family_id = ${a.familyId}`)];

    // After it: a third phone joins, a writes, then removes b (closing epoch 1 after that record).
    const c = new TestClient(url);
    const { qr, secret } = await a.invite();
    await c.claim(qr);
    await (await a.reviewClaim(qr.i, secret)).approve();
    expect(await c.finishJoin(qr)).toBe(true);
    const after = a.seal('log', randomUUID(), { after: 'backup' });
    await a.push([after]);
    await a.pull();
    await a.removeDevice(b.deviceId);
    expect(a.state!.closedAt.get(1)).toBe(2);
    await c.refresh();
    await c.pull();

    // The server dies and comes back from the backup.
    await db`delete from families where id = ${a.familyId}`;
    for (const t of ['families', ...tables]) if (backup[t]!.length) await db`insert into ${db(t)} ${db(backup[t]!)}`;
    await runAdmin(app.get(DB), app.get(Entitlements), app.get(PurchasesService), ['restored'], () => {});

    // In the meantime b, a member again as far as the server knows, writes with the key it still has. Its seq (2)
    // is within what the log let epoch 1 have: only the restore's floor tells it from genuine history.
    await b.login();
    const evil = b.seal('log', randomUUID(), { written: 'after the backup' });
    expect((await b.push([evil])).seq).toBe(2);
    // c joined after the backup: the server doesn't know it yet.
    await expectStatus(c.login(), 404);

    // a's next run gives back the log (c's add, b's removal, the epoch), then grants what's missing.
    await a.login();
    await a.refresh();
    await a.heal();
    expect(a.log).toHaveLength(5);
    await expectStatus(b.login(), 404);
    // Its pull notices the restore: everything again, then a pushes all it has. It had pulled epoch 1 to its end
    // before rotating, so it takes nothing of that epoch again: neither b's old-key record nor the backup's copy of
    // `before`, which it already has.
    expect(a.pulledEpochs).toBe(0);
    const pulled = await a.pull();
    expect(a.pulledEpochs).toBe(1);
    expect(a.resynced).toBe(true);
    expect(pulled.map((p) => p.record.id)).toEqual([]);
    expect(a.rejected).toEqual(expect.arrayContaining([evil.id, before.id]));
    await a.push([a.seal('log', before.id, { before: 'backup' }, { updatedAt: before.updatedAt }), a.seal('log', after.id, { after: 'backup' }, { updatedAt: after.updatedAt })]);

    // c is back in, with its key, and gets what the server lost. It had pulled epoch 1 to its end, so it takes
    // nothing of that epoch again: the backup's copy of `before` is one it already has, and b's would be new.
    await c.login();
    await c.refresh();
    expect(c.pulledEpochs).toBe(1);
    const atC = await c.pull();
    expect(c.resynced).toBe(true);
    expect(atC.map((p) => p.record.id)).toEqual([after.id]);
    expect(c.rejected).toEqual(expect.arrayContaining([evil.id, before.id]));
    // A phone that joins now gets everything, `before` too. (It also takes b's record, as any phone joining later
    // would: without the history, it can't tell one from the other. See sync.md.)
    const d = new TestClient(url);
    const invite = await a.invite();
    await d.claim(invite.qr);
    await (await a.reviewClaim(invite.qr.i, invite.secret)).approve();
    expect(await d.finishJoin(invite.qr)).toBe(true);
    expect((await d.pull()).map((p) => p.record.id)).toEqual(expect.arrayContaining([before.id, after.id]));
  });

  it('a phone approved without its keys gets them on the next sync of any other phone', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const b = new TestClient(url);
    const { qr, secret } = await a.invite();
    await b.claim(qr);
    const invite = await a.request<{ claimant: { deviceId: string; signKey: string; boxKey: string } }>('GET', `/v1/invites/${qr.i}`);
    const c = invite.claimant;
    // The approval stopped after the log entry: no grant.
    await a.append({ type: 'add', deviceId: c.deviceId, keys: { sign: fromBase64(c.signKey), box: fromBase64(c.boxKey) } });
    expect(await b.finishJoin(qr)).toBe(true);
    expect(b.familyKeys.size).toBe(0);
    await a.refresh();
    expect(a.missing).toEqual([{ recipient: b.deviceId, epochs: [1] }]);
    await a.heal();
    await b.refresh();
    expect(b.familyKeys.get(1)).toEqual(a.familyKeys.get(1));
    expect(a.missing).toEqual([]);
  });

  it('a removal whose rotation failed is finished by the next sync', async () => {
    const { a, b } = await pairedFamily();
    await a.append({ type: 'remove', deviceId: b.deviceId }); // and then the app was killed
    await a.refresh();
    expect(a.state!.rotationDue).toBe(true);
    await a.heal();
    expect(a.currentEpoch).toBe(2);
    expect(a.state!.rotationDue).toBe(false);
  });

  it('replacing the recovery key starts a new epoch, sealed to the new words only', async () => {
    const { a, b } = await pairedFamily();
    const oldWords = newRecoveryWords();
    await a.setRecovery(oldWords);
    const newWords = newRecoveryWords();
    await a.setRecovery(newWords);
    await a.heal();
    expect(a.currentEpoch).toBe(2);
    await b.refresh();
    expect(b.familyKeys.get(2)).toEqual(a.familyKeys.get(2));
    const [row] = await db`select count(*)::int as n from family_keys where family_id = ${a.familyId} and recipient = ${RECOVERY_SIGNER} and epoch = 2`;
    expect(row.n).toBe(1);
    // The new words still recover everything.
    await a.push([a.seal('log', randomUUID(), { after: 'replace' })]);
    const fresh = new TestClient(url);
    await fresh.recover(newWords);
    expect((await fresh.pull()).map((r) => r.body)).toContainEqual({ after: 'replace' });
  });

  it("a grant can't replace a key someone already has", async () => {
    const { a, b } = await pairedFamily();
    const [before] = await db`select sealed from family_keys where family_id = ${a.familyId} and recipient = ${b.deviceId} and epoch = 1`;
    const { newSymmetricKey, seal } = await import('@subby/shared/crypto');
    await a.request('POST', '/v1/keys/grant', { recipient: b.deviceId, keys: [{ epoch: 1, sealed: toBase64(seal(b.identity.box.publicKey, newSymmetricKey())) }] });
    const [after] = await db`select sealed from family_keys where family_id = ${a.familyId} and recipient = ${b.deviceId} and epoch = 1`;
    expect(after.sealed).toBe(before.sealed);
  });

  it('rejects device log entries that are forged or out of order', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const outsider = new TestClient(url);
    const { appendEntry } = await import('@subby/shared/crypto');
    const forged = appendEntry(a.state, a.log.length, { id: a.deviceId, keys: outsider.identity }, {
      type: 'add',
      deviceId: outsider.deviceId,
      keys: { sign: outsider.identity.sign.publicKey, box: outsider.identity.box.publicKey },
    }, Date.now());
    await expectStatus(a.request('POST', '/v1/families/me/log', { entry: forged }), 400);
  });

  it('recovers a family with only the recovery words', async () => {
    const a = new TestClient(url);
    await a.createFamily();
    const words = newRecoveryWords();
    await a.setRecovery(words);
    await a.push([a.seal('child', randomUUID(), { name: 'Sam' })]);

    // Every phone is lost; a fresh install has only the words.
    const fresh = new TestClient(url);
    await fresh.recover(words);
    expect(fresh.state!.members.has(fresh.deviceId)).toBe(true);
    expect((await fresh.pull()).map((r) => r.body)).toEqual([{ name: 'Sam' }]);

    // The recovery key can enroll, but not sync or rotate by itself.
    const rec = new TestClient(url);
    const { recoveryIdentity } = await import('@subby/shared/crypto');
    const id = recoveryIdentity(words);
    await rec.login(id, { recoverySignKey: toBase64(id.sign.publicKey) });
    await expectStatus(rec.request('GET', '/v1/sync/pull'), 403);
    await expectStatus(rec.request('POST', '/v1/keys/rotate', { entry: fresh.log[0], sealed: {} }), 403);
    // Nor grant to anyone but the phone it added: grants are first-come, so it could hand out keys that don't open.
    await expectStatus(rec.request('POST', '/v1/keys/grant', { recipient: a.deviceId, keys: [{ epoch: 1, sealed: 'AAAA' }] }), 403);
    await expectStatus(rec.request('POST', '/v1/keys/grant', { recipient: 'recovery', keys: [{ epoch: 1, sealed: 'AAAA' }] }), 403);
  });

  it('after a recovery, the lost phones are removed with one new epoch', async () => {
    const { a, b } = await pairedFamily();
    const words = newRecoveryWords();
    await a.setRecovery(words);

    // Both phones are lost. The recovered phone removes them in one go: two removes, then a single rotation.
    const fresh = new TestClient(url);
    await fresh.recover(words);
    expect([...fresh.state!.members.keys()].sort()).toEqual([a.deviceId, b.deviceId, fresh.deviceId].sort());
    await fresh.removeDevices([a.deviceId, b.deviceId]);
    expect([...fresh.state!.members.keys()]).toEqual([fresh.deviceId]);
    expect(fresh.state!.epoch).toBe(2);
    expect(fresh.state!.rotationDue).toBe(false);

    // The lost phones can't sign in any more (no longer members); the words still recover the new epoch.
    await expectStatus(a.login(), 404);
    await expectStatus(b.login(), 404);
    await fresh.push([fresh.seal('log', randomUUID(), { after: 'recovery' })]);
    const again = new TestClient(url);
    await again.recover(words);
    expect(again.familyKeys.has(2)).toBe(true);
    expect((await again.pull()).map((r) => r.body)).toContainEqual({ after: 'recovery' });
  });

  it('rotations include the recovery key, so recovery still works afterwards', async () => {
    const { a, b } = await pairedFamily();
    const words = newRecoveryWords();
    await a.setRecovery(words);
    await a.removeDevice(b.deviceId);
    await a.push([a.seal('log', randomUUID(), { epoch: 2 })]);
    const fresh = new TestClient(url);
    await fresh.recover(words);
    expect(fresh.familyKeys.has(2)).toBe(true);
    expect((await fresh.pull()).map((r) => r.body)).toContainEqual({ epoch: 2 });
  });

  it('notifies open apps live', async () => {
    const { a, b } = await pairedFamily();
    const live = await b.live();
    const own = await a.live();
    await a.push([a.seal('log', randomUUID(), {})]);
    await until(() => live.messages.some((m) => m.type === 'seq'));
    // Not the phone that pushed: it knows, and would sync once more for nothing. It still hears of others' changes.
    expect(own.messages.filter((m) => m.type === 'seq')).toEqual([]);
    await b.push([b.seal('log', randomUUID(), {})]);
    await until(() => own.messages.some((m) => m.type === 'seq'));
    // The same for the family log and keys: a new key from one phone reaches the others, not itself.
    await a.rotate();
    await until(() => ['log', 'keys'].every((type) => live.messages.some((m) => m.type === type)));
    await b.refresh(); // takes the new key
    await b.push([b.seal('log', randomUUID(), {})]); // after the rotation's messages, on the same socket
    await until(() => own.messages.filter((m) => m.type === 'seq').length === 2);
    expect(own.messages.filter((m) => m.type === 'log' || m.type === 'keys')).toEqual([]);
    live.close();
    own.close();
  });

  it('never stores readable data', async () => {
    const { a } = await pairedFamily();
    await a.push([a.seal('child', randomUUID(), { name: 'Zebediah Plaintextson', notes: 'allergic to peanuts' })]);
    const dump = JSON.stringify(await db`select * from records`) + JSON.stringify(await db`select * from device_log`);
    expect(dump).not.toMatch(/Zebediah|Plaintextson|peanuts/);
  });

  describe('push', () => {
    const register = (c: TestClient, token: string, platform = 'android') => c.request('PUT', '/v1/push/token', { token, platform });
    const tokensOf = async (familyId: string) => (await db`select token from push_tokens where family_id = ${familyId}`).map((r) => r.token as string);

    it('says whether it sends pushes', async () => {
      expect(await new TestClient(url).request('GET', '/v1/info')).toMatchObject({ push: true });
    });

    it("wakes the family's other phones with a content-free ping after a write", async () => {
      const { a, b } = await pairedFamily();
      const tokenA = `fcm-a-${randomUUID()}`;
      const tokenB = `fcm-b-${randomUUID()}`;
      await register(a, tokenA);
      await register(b, tokenB);
      await a.push([a.seal('log', randomUUID(), { secret: 'Zebediah' })]);
      await until(() => pushed.some((m) => m.to === tokenB), 5000);
      const toB = pushed.filter((m) => m.to === tokenB);
      expect(toB).toHaveLength(1);
      expect(toB[0]).toMatchObject({ data: { kind: 'sync' } });
      expect(toB[0]!.notification).toBeUndefined();
      expect(JSON.stringify(toB)).not.toMatch(/Zebediah/);
      expect(pushed.some((m) => m.to === tokenA)).toBe(false); // the writer itself isn't woken
    });

    it('drops tokens the push service no longer knows, and those of removed phones', async () => {
      const { a, b } = await pairedFamily();
      await register(a, `fcm-gone-${randomUUID()}`);
      await register(b, `fcm-b-${randomUUID()}`);
      expect(await tokensOf(a.familyId)).toHaveLength(2);
      await app.get(PushService).send(a.familyId, null);
      expect(await tokensOf(a.familyId)).toHaveLength(1);
      await a.removeDevice(b.deviceId);
      expect(await tokensOf(a.familyId)).toHaveLength(0);
    });

    it('wakes a phone another phone removed, so it finds out, but not one that leaves', async () => {
      const { a, b } = await pairedFamily();
      const tokenA = `fcm-a-${randomUUID()}`;
      const tokenB = `fcm-b-${randomUUID()}`;
      await register(a, tokenA);
      await register(b, tokenB);
      await a.removeDevice(b.deviceId);
      await until(() => pushed.some((m) => m.to === tokenB), 5000);
      expect(pushed.filter((m) => m.to === tokenB)[0]).toMatchObject({ data: { kind: 'sync' } });
      expect(await tokensOf(a.familyId)).toEqual([tokenA]);

      const { a: c, b: d } = await pairedFamily();
      const tokenD = `fcm-d-${randomUUID()}`;
      await register(d, tokenD);
      await d.append({ type: 'remove', deviceId: d.deviceId }); // leaving: it removes itself
      await c.push([c.seal('log', randomUUID(), {})]); // something else is sent meanwhile
      await new Promise((r) => setTimeout(r, 300));
      expect(pushed.some((m) => m.to === tokenD)).toBe(false);
    });

    it('wakes a removed phone when its removal comes back with a restored log', async () => {
      const { a, b } = await pairedFamily();
      const tokenB = `fcm-b-${randomUUID()}`;
      await register(b, tokenB);
      const { appendEntry } = await import('@subby/shared/crypto');
      const removal = appendEntry(a.state, a.log.length, { id: a.deviceId, keys: a.identity }, { type: 'remove', deviceId: b.deviceId }, Date.now());
      await db`update families set restore_gen = restore_gen + 1, log_restorable = true where id = ${a.familyId}`;
      await a.request('POST', '/v1/families/me/log/restore', { entries: [removal] });
      await until(() => pushed.some((m) => m.to === tokenB), 5000);
      expect(pushed.filter((m) => m.to === tokenB)[0]).toMatchObject({ data: { kind: 'sync' } });
    });

    it('wakes iPhones with a content-free background push through APNs', async () => {
      const { a, b } = await pairedFamily();
      const tokenB = `apns-${randomUUID()}`;
      await register(b, tokenB, 'ios');
      await a.push([a.seal('log', randomUUID(), { secret: 'Zebediah' })]);
      await until(() => apnsPushed.some((m) => m.to === tokenB), 5000);
      const toB = apnsPushed.filter((m) => m.to === tokenB);
      expect(toB).toHaveLength(1);
      expect(toB[0]).toMatchObject({
        sandbox: false,
        headers: { 'apns-push-type': 'background', 'apns-priority': '5', 'apns-topic': 'baby.subby.app' },
        body: { aps: { 'content-available': 1 }, kind: 'sync' },
      });
      expect(JSON.stringify(toB)).not.toMatch(/Zebediah/);
    });

    it('tries the sandbox for tokens of development builds, and drops unregistered ones', async () => {
      const { a, b } = await pairedFamily();
      const dev = `apns-sandbox-${randomUUID()}`;
      await register(b, dev, 'ios');
      expect(await app.get(PushService).send(a.familyId, a.deviceId)).toBe(1);
      expect(apnsPushed.filter((m) => m.to === dev).map((m) => m.sandbox)).toEqual([true]);
      expect(await tokensOf(a.familyId)).toEqual([dev]);
      await register(b, `apns-gone-${randomUUID()}`, 'ios');
      expect(await app.get(PushService).send(a.familyId, a.deviceId)).toBe(0);
      expect(await tokensOf(a.familyId)).toEqual([]);
    });

    it('wakes a removed iPhone too', async () => {
      const { a, b } = await pairedFamily();
      const tokenB = `apns-${randomUUID()}`;
      await register(b, tokenB, 'ios');
      await a.removeDevice(b.deviceId);
      await until(() => apnsPushed.some((m) => m.to === tokenB), 5000);
    });

    it('says whether it kept a token, so a phone asks again once its platform can be reached', async () => {
      const { a } = await pairedFamily();
      expect(await register(a, `fcm-${randomUUID()}`)).toEqual({ kept: true });
      expect(await register(a, `apns-${randomUUID()}`, 'ios')).toEqual({ kept: true });
    });

    it('a phone can replace or remove its token', async () => {
      const { a } = await pairedFamily();
      await register(a, 'fcm-one');
      await register(a, 'fcm-two');
      expect(await tokensOf(a.familyId)).toEqual(['fcm-two']);
      await a.request('DELETE', '/v1/push/token');
      expect(await tokensOf(a.familyId)).toEqual([]);
    });
  });

  describe('photos', () => {
    const photo = (text: string) => new TextEncoder().encode(`JPEG ${text} `.repeat(30_000)); // ~300 KB, several chunks
    const exists = (c: TestClient, id: string) =>
      c.downloadFile({ id, key: 'x' }).then(
        () => true,
        (e: unknown) => !(e instanceof HttpError && e.status === 404),
      );

    it('syncs an encrypted photo to the other phone', async () => {
      const { a, b } = await pairedFamily();
      const ref = await a.uploadFile(photo('baby'));
      const id = randomUUID();
      await a.push([a.seal('child', id, { name: 'Ada', photoBlob: ref }, { blobs: [ref.id] })]);
      const [pulled] = (await b.pull()).filter((p) => p.record.id === id);
      const got = await b.downloadFile((pulled!.body as { photoBlob: { id: string; key: string } }).photoBlob);
      expect(new TextDecoder().decode(got.subarray(0, 9))).toBe('JPEG baby');
      expect(got.length).toBe(photo('baby').length);
    });

    it('stores only ciphertext', async () => {
      const { a } = await pairedFamily();
      const ref = await a.uploadFile(photo('secretface'));
      const files = readdirSync(blobDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name === ref.id);
      expect(files).toHaveLength(1);
      expect(readFileSync(join(files[0]!.parentPath, files[0]!.name)).toString('latin1')).not.toMatch(/secretface|JPEG/);
    });

    it("deletes a record's old photo when it changes and all of them when it's deleted", async () => {
      const { a } = await pairedFamily();
      const id = randomUUID();
      const first = await a.uploadFile(photo('one'));
      await a.push([a.seal('child', id, { photoBlob: first }, { blobs: [first.id], updatedAt: 1 })]);
      // An edit that leaves the list out keeps the photo (older apps don't send it).
      await a.push([a.seal('child', id, { photoBlob: first, name: 'edited' }, { updatedAt: 2 })]);
      expect(await exists(a, first.id)).toBe(true);

      const second = await a.uploadFile(photo('two'));
      await a.push([a.seal('child', id, { photoBlob: second }, { blobs: [second.id], updatedAt: 3 })]);
      expect(await exists(a, first.id)).toBe(false);
      expect(await exists(a, second.id)).toBe(true);

      await a.push([a.seal('child', id, null, { deleted: true, updatedAt: 4 })]);
      expect(await exists(a, second.id)).toBe(false);
      const [{ n }] = await db`select count(*)::int as n from blobs where id in (${first.id}, ${second.id})`;
      expect(n).toBe(0);
    });

    it('a stale push does not touch the photos of the newer version', async () => {
      const { a, b } = await pairedFamily();
      const id = randomUUID();
      const kept = await a.uploadFile(photo('kept'));
      await a.push([a.seal('child', id, { photoBlob: kept }, { blobs: [kept.id], updatedAt: 10 })]);
      const res = await b.push([b.seal('child', id, {}, { blobs: [], updatedAt: 5 })]);
      expect(res.stale).toEqual([id]);
      expect(await exists(a, kept.id)).toBe(true);
    });

    it('sweeps uploads that no record lists', async () => {
      const { a } = await pairedFamily();
      const orphan = await a.uploadFile(photo('orphan'));
      const linked = await a.uploadFile(photo('linked'));
      await a.push([a.seal('log', randomUUID(), { photoBlob: linked }, { blobs: [linked.id] })]);
      const sweeper = app.get(BlobsService);
      await sweeper.sweep(Date.now());
      expect(await exists(a, orphan.id)).toBe(true); // still within the grace period
      await sweeper.sweep(Date.now() + 25 * 60 * 60 * 1000);
      expect(await exists(a, orphan.id)).toBe(false);
      expect(await exists(a, linked.id)).toBe(true);
    });

    it("other families and removed phones can't download", async () => {
      const { a, b } = await pairedFamily();
      const ref = await a.uploadFile(photo('private'));
      const stranger = new TestClient(url);
      await stranger.createFamily();
      await expectStatus(stranger.downloadFile(ref), 404);
      await a.removeDevice(b.deviceId);
      await expectStatus(b.downloadFile(ref), 401);
    });

    it("a record can't take over another record's photo", async () => {
      const { a, b } = await pairedFamily();
      const ref = await a.uploadFile(photo('mine'));
      await a.push([a.seal('child', randomUUID(), { photoBlob: ref }, { blobs: [ref.id] })]);
      // Another record lists it, then drops it: the photo stays with the first record.
      const other = randomUUID();
      await b.push([b.seal('log', other, {}, { blobs: [ref.id], updatedAt: 1 })]);
      await b.push([b.seal('log', other, {}, { blobs: [], updatedAt: 2 })]);
      expect(await exists(a, ref.id)).toBe(true);
    });

    it("a taken id is refused before the stored file is touched, from another family too", async () => {
      const { a } = await pairedFamily();
      const ref = await a.uploadFile(photo('original'));
      const stranger = new TestClient(url);
      await stranger.createFamily();
      const res = await fetch(`${url}/v1/blobs/${ref.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${stranger.token}` },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(res.status).toBe(409);
      const got = await a.downloadFile(ref);
      expect(new TextDecoder().decode(got.subarray(0, 13))).toBe('JPEG original');
    });

    it('rejects ids that are taken, empty bodies and missing auth', async () => {
      const { a } = await pairedFamily();
      const ref = await a.uploadFile(photo('x'));
      const put = (id: string, body: Uint8Array<ArrayBuffer>, token = a.token) =>
        fetch(`${url}/v1/blobs/${id}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${token}` }, body });
      expect((await put(ref.id, new Uint8Array([1]))).status).toBe(409);
      expect((await put(randomUUID(), new Uint8Array())).status).toBe(400);
      expect((await put(randomUUID(), new Uint8Array([1]), '')).status).toBe(401);
    });
  });

  describe('deleting a family', () => {
    const tables = ['families', 'device_log', 'devices', 'family_keys', 'sessions', 'invites', 'blobs', 'push_tokens', 'records'];
    /** Rows left for the family, per table (the families table is keyed by id). */
    const leftovers = async (familyId: string) => {
      const counts: Record<string, number> = {};
      for (const t of tables) {
        const [row] = await db.unsafe(`select count(*)::int as n from ${t} where ${t === 'families' ? 'id' : 'family_id'} = $1`, [familyId]);
        if (row!.n) counts[t] = row!.n as number;
      }
      return counts;
    };
    const storedFile = (id: string) => readdirSync(blobDir, { recursive: true, withFileTypes: true }).some((f) => f.isFile() && f.name === id);

    /** A family with data in every table: records, a photo, a push token, an open invite, a recovery key. */
    async function fullFamily() {
      const { a, b } = await pairedFamily();
      const ref = await a.uploadFile(new TextEncoder().encode('JPEG of the family'));
      await a.push([a.seal('child', randomUUID(), { name: 'Sam' }, { blobs: [ref.id] })]);
      await b.request('PUT', '/v1/push/token', { token: 'fcm-b', platform: 'android' });
      await a.invite();
      const words = newRecoveryWords();
      await a.setRecovery(words);
      expect(Object.keys(await leftovers(a.familyId))).toEqual(expect.arrayContaining(tables));
      expect(storedFile(ref.id)).toBe(true);
      return { a, b, ref, words };
    }

    it('any member can delete everything the server holds for the family', async () => {
      const { a, b, ref, words } = await fullFamily();
      const socket = await b.live();
      await a.request('DELETE', '/v1/families/me');
      expect(await leftovers(a.familyId)).toEqual({});
      expect(storedFile(ref.id)).toBe(false);
      await until(() => socket.closeCode() === 4401);
      // The other phone, and the recovery words, can't log in any more (as if removed).
      await expectStatus(b.login(), 404);
      await expectStatus(new TestClient(url).recover(words), 404);
    });

    it('the recovery key can delete a family whose phones are lost', async () => {
      const { a, words } = await fullFamily();
      const recovery = recoveryIdentity(words);
      const rescuer = new TestClient(url);
      await rescuer.login(recovery, { recoverySignKey: toBase64(recovery.sign.publicKey) });
      await rescuer.request('DELETE', '/v1/families/me');
      expect(await leftovers(a.familyId)).toEqual({});
    });

    it('is deleted when its last phone leaves, recovery key and all', async () => {
      const { a, b, ref } = await fullFamily();
      await b.refresh();
      await b.append({ type: 'remove', deviceId: b.deviceId });
      expect(await leftovers(a.familyId)).toHaveProperty('records');
      await a.refresh();
      await a.append({ type: 'remove', deviceId: a.deviceId });
      expect(await leftovers(a.familyId)).toEqual({});
      expect(storedFile(ref.id)).toBe(false);
    });

    it('needs a login, and only deletes the caller\'s own family', async () => {
      const { a } = await pairedFamily();
      const other = await pairedFamily();
      await expectStatus(new TestClient(url).request('DELETE', '/v1/families/me'), 401);
      await other.a.request('DELETE', '/v1/families/me');
      expect(await leftovers(a.familyId)).toMatchObject({ families: 1, devices: 2 });
      expect(await leftovers(other.a.familyId)).toEqual({});
    });
  });

  describe('payments (hosted)', () => {
    let hosted: Awaited<ReturnType<typeof createApp>>;
    let base = '';
    let play: Server;
    const apple = appleTestSigner();
    /** The fake Play API's purchases by token, and what was acknowledged or consumed. */
    const playPurchases = new Map<
      string,
      { product: string; purchaseState: number; obfuscatedExternalAccountId?: string; consumptionState: number; acknowledgementState: number; anyProduct?: boolean }
    >();
    const voided: string[] = [];
    /** The fake Play API's orders by number, and the refunds asked for (`stuck`: paid back, purchase still valid). */
    const playOrders = new Map<string, { state: string; purchaseToken: string; product: string; stuck?: boolean }>();
    const refundsAsked: string[] = [];

    beforeAll(async () => {
      play = createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const send = (status: number, body: unknown = {}) => {
            res.statusCode = status;
            res.end(JSON.stringify(body));
          };
          if (req.url === '/token') {
            const claims = new URLSearchParams(raw).get('assertion')!.split('.')[1]!;
            const { scope } = JSON.parse(Buffer.from(claims, 'base64url').toString()) as { scope: string };
            return send(scope.includes('androidpublisher') ? 200 : 401, { access_token: 'play-access', expires_in: 3600 });
          }
          if (req.headers.authorization !== 'Bearer play-access') return send(401);
          const path = decodeURIComponent(req.url!.split('?')[0]!);
          if (path === '/play/applications/baby.subby.app/purchases/voidedpurchases') {
            return send(200, { voidedPurchases: voided.map((purchaseToken) => ({ purchaseToken })) });
          }
          const o = /^\/play\/applications\/baby\.subby\.app\/orders\/([^/:]+)(:refund)?$/.exec(path);
          if (o) {
            const order = playOrders.get(o[1]!);
            if (!order) return send(404);
            if (!o[2]) return send(200, { state: order.state, purchaseToken: order.purchaseToken, lineItems: [{ productId: order.product }] });
            refundsAsked.push(req.url!.slice(req.url!.indexOf('GPA')));
            order.state = 'REFUNDED';
            if (!order.stuck) playPurchases.get(order.purchaseToken)!.purchaseState = 1;
            return send(204);
          }
          const m = /^\/play\/applications\/baby\.subby\.app\/purchases\/products\/([^/]+)\/tokens\/([^/:]+)(:consume|:acknowledge)?$/.exec(path);
          const purchase = m && playPurchases.get(m[2]!);
          // `anyProduct`: a Play API that answers for any product in the URL (the server checks `productId` itself).
          if (!m || !purchase || (purchase.product !== m[1] && !purchase.anyProduct)) return send(404);
          if (m[3] === ':consume') purchase.consumptionState = 1;
          if (m[3] === ':acknowledge') purchase.acknowledgementState = 1;
          const { product, anyProduct: _, ...state } = purchase;
          send(200, m[3] ? {} : { ...state, productId: product });
        });
      });
      await new Promise<void>((resolve) => play.listen(0, '127.0.0.1', resolve));
      const playUrl = `http://127.0.0.1:${(play.address() as { port: number }).port}`;
      hosted = await createApp({
        databaseUrl: ADMIN_URL.replace(/\/[^/]+$/, `/${dbName}`),
        port: 0,
        mode: 'hosted',
        migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
        blobs: { kind: 'disk', dir: blobDir },
        push: { kind: 'none' },
        rateLimit: false,
        trustProxy: false,
        stores: {
          google: { clientEmail: 'play@subby-test.iam.gserviceaccount.com', privateKey: fcmKey.privateKey, tokenUri: `${playUrl}/token`, packageName: 'baby.subby.app', apiUrl: `${playUrl}/play` },
          apple: { bundleId: 'baby.subby.app', roots: [apple.rootPem], allowSandbox: false },
          test: true,
        },
      });
      await hosted.listen({ port: 0, host: '127.0.0.1' });
      base = (await hosted.getUrl()).replace('[::1]', '127.0.0.1');
    });

    afterAll(async () => {
      await hosted?.close();
      play?.close();
    });

    const entitlement = (c: TestClient) => c.request<EntitlementResponse>('GET', '/v1/entitlement');
    const buy = (c: TestClient, store: 'google' | 'apple' | 'test', product: string, token: string, move?: boolean) =>
      c.request<EntitlementResponse>('POST', '/v1/purchases', { store, product, token, move });
    /** The 409 body a request fails with. */
    const conflict = async <T>(promise: Promise<unknown>) => {
      const error = await promise.then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).status).toBe(409);
      return (error as HttpError).body as T;
    };
    /** A purchase tied to another family. */
    const inUse = (promise: Promise<unknown>) => conflict<PurchaseInUseResponse>(promise);
    /** A join refused: the family has no room. */
    const full = (promise: Promise<unknown>) => conflict<FamilyFullResponse>(promise);
    const googlePurchase = (c: TestClient, product: string, state = 0) => {
      const token = `token-${randomUUID()}`;
      playPurchases.set(token, { product, purchaseState: state, obfuscatedExternalAccountId: c.deviceId, consumptionState: 0, acknowledgementState: 0 });
      return token;
    };
    const appleTransaction = (c: TestClient, product: string, over: object = {}) =>
      apple.sign({ originalTransactionId: String(Math.floor(Math.random() * 1e12)), bundleId: 'baby.subby.app', productId: product, environment: 'Production', appAccountToken: c.deviceId, ...over });
    /** Moves the family's start (and its devices' joining, keeping their order) `days` back. */
    const ageFamily = async (c: TestClient, days: number) => {
      const [{ created }] = await db`select extract(epoch from now() - created_at) * 1000 as created from families where id = ${c.familyId}`;
      const shift = days * 86_400_000 - Number(created);
      await db`update families set created_at = created_at - make_interval(secs => ${shift / 1000}) where id = ${c.familyId}`;
      await db`update devices set added_at = added_at - make_interval(secs => ${shift / 1000}) where family_id = ${c.familyId}`;
    };
    /** A new device joins `a`'s family. */
    const join = async (a: TestClient) => {
      const { qr, secret } = await a.invite();
      const phone = new TestClient(base);
      await phone.claim(qr);
      await (await a.reviewClaim(qr.i, secret)).approve();
      await phone.finishJoin(qr);
      return phone;
    };
    const write = (c: TestClient) => c.push([c.seal('child', randomUUID(), { name: 'Sam' })]);

    it('a self-hosted server is free: nothing to buy', async () => {
      const { a } = await pairedFamily();
      expect(await entitlement(a)).toMatchObject({ access: 'free', tier: 'none', deviceLimit: null, trialEndsAt: null, photoLimit: null });
      await expectStatus(buy(a, 'google', 'sync_family', 'x'), 400);
    });

    it('a new family syncs for 14 days with up to 10 devices, then 48 hours of grace, then only pulls', async () => {
      const { a, b } = await pairedFamily(base);
      const trial = await entitlement(a);
      expect(trial).toMatchObject({ access: 'trial', tier: 'none', deviceLimit: 10 });
      expect(trial.trialEndsAt! - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
      expect(trial.photoLimit).toBe(2 * 1024 ** 3);
      await write(a);

      await ageFamily(a, 15);
      expect(await entitlement(a)).toMatchObject({ access: 'grace', deviceLimit: 0 });
      await write(a);

      await ageFamily(a, 17);
      expect((await entitlement(a)).access).toBe('readOnly');
      await expectStatus(write(a), 402);
      await expectStatus(a.uploadFile(new Uint8Array([1, 2, 3])), 402);
      // Pulling, and managing the family, still work.
      await b.pull();
      await a.refresh();
    });

    it('the trial counts from when a second device first joins, once', async () => {
      // Set up alone: 14 days from creating the family, and the second device's joining starts them over.
      const a = new TestClient(base);
      await a.createFamily();
      expect(await entitlement(a)).toMatchObject({ access: 'trial', trialStartsOnJoin: true });
      await ageFamily(a, 20);
      expect((await entitlement(a)).access).toBe('readOnly');
      // Joining a family with no room is fine for its first second device: that starts the trial.
      const partner = await join(a);
      const shared = await entitlement(partner);
      expect(shared).toMatchObject({ access: 'trial', trialStartsOnJoin: false });
      expect(shared.trialEndsAt! - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
      expect((await entitlement(a)).access).toBe('trial');
      await write(a);

      // Only once: after the partner leaves, a family with no room can't take another device.
      await ageFamily(a, 40);
      await a.removeDevice(partner.deviceId);
      expect((await entitlement(a)).trialStartsOnJoin).toBe(false);
      expect(await full(join(a))).toMatchObject({ familyFull: true, deviceLimit: 0 });
    });

    it('Backup unlocks one device, and the upgrade (from another store account) makes it Family', async () => {
      const { a, b } = await pairedFamily(base);
      await ageFamily(a, 30);
      const backup = googlePurchase(a, 'sync_backup');
      const after = await buy(a, 'google', 'sync_backup', backup);
      expect(after).toMatchObject({ access: 'paid', tier: 'backup', deviceLimit: 1 });
      expect(playPurchases.get(backup)!.acknowledgementState).toBe(1);
      // The devices that joined first write: b is over the limit.
      expect(after.devices).toEqual([
        { id: a.deviceId, access: 'paid' },
        { id: b.deviceId, access: 'readOnly' },
      ]);
      await write(a);
      await expectStatus(write(b), 402);
      // Sending it again changes nothing.
      expect((await buy(a, 'google', 'sync_backup', backup)).tier).toBe('backup');

      // The partner pays the other half.
      const upgrade = googlePurchase(b, 'sync_family_upgrade');
      expect(await buy(b, 'google', 'sync_family_upgrade', upgrade)).toMatchObject({ access: 'paid', tier: 'family', deviceLimit: 10 });
      await write(b);
      expect((await entitlement(a)).devices.map((d) => d.access)).toEqual(['paid', 'paid']);
      await join(a);
    });

    it('a full family refuses another device; removing one makes room', async () => {
      const { a, b } = await pairedFamily(base);
      await ageFamily(a, 30);
      await buy(a, 'google', 'sync_backup', googlePurchase(a, 'sync_backup'));
      expect(await full(join(a))).toMatchObject({ familyFull: true, deviceLimit: 1 });
      // Removing the device over the limit leaves a at 1 of 1: still full.
      await a.removeDevice(b.deviceId);
      expect(await full(join(a))).toMatchObject({ familyFull: true });
      // Family: room again.
      await buy(a, 'google', 'sync_family', googlePurchase(a, 'sync_family'));
      const c = await join(a);
      expect((await entitlement(c)).access).toBe('paid');
    });

    it('recovering a full family may go one over; the recovered device writes once the lost one is gone', async () => {
      const { a, b } = await pairedFamily(base);
      const words = newRecoveryWords();
      await a.setRecovery(words);
      await ageFamily(a, 30);
      await buy(a, 'google', 'sync_backup', googlePurchase(a, 'sync_backup'));
      await a.removeDevice(b.deviceId);
      // a is lost: a new phone recovers with the words, one over Backup's 1.
      const phone = new TestClient(base);
      await phone.recover(words);
      expect((await entitlement(phone)).access).toBe('readOnly');
      // Never two over.
      await expectStatus(new TestClient(base).recover(words), 409);
      await phone.removeDevice(a.deviceId);
      expect((await entitlement(phone)).access).toBe('paid');
      await write(phone);
    });

    it('a family whose trial ended without a purchase can still be recovered, to read', async () => {
      const { a, b } = await pairedFamily(base);
      const words = newRecoveryWords();
      await a.setRecovery(words);
      await write(a);
      await ageFamily(a, 30);
      // Both devices are lost, and there's room for none: the words still bring the data back.
      const phone = new TestClient(base);
      await phone.recover(words);
      expect((await phone.pull()).map((r) => r.body)).toEqual([{ name: 'Sam' }]);
      expect(await entitlement(phone)).toMatchObject({ access: 'readOnly', tier: 'none', deviceLimit: 0 });
      await expectStatus(write(phone), 402);
      // Removing the lost ones makes no room without a purchase; buying does.
      await phone.removeDevice(a.deviceId);
      await phone.removeDevice(b.deviceId);
      expect((await entitlement(phone)).access).toBe('readOnly');
      await buy(phone, 'google', 'sync_family', googlePurchase(phone, 'sync_family'));
      await write(phone);
    });

    it('a purchase moves to another family only when asked, and at most once a month', async () => {
      const first = await pairedFamily(base);
      await ageFamily(first.a, 30);
      const token = googlePurchase(first.a, 'sync_family');
      await buy(first.a, 'google', 'sync_family', token);

      // The same store account in another family (a new family, or a partner sharing the account): asked first.
      const second = await pairedFamily(base);
      await ageFamily(second.a, 30);
      const asked = await inUse(buy(second.a, 'google', 'sync_family', token));
      expect(asked).toMatchObject({ purchaseInUse: true });
      expect(asked.movableAt).toBeUndefined();
      expect((await entitlement(first.a)).access).toBe('paid');

      expect((await buy(second.a, 'google', 'sync_family', token, true)).tier).toBe('family');
      // The family it left: 48 hours from now, then only pulling.
      expect(await entitlement(first.a)).toMatchObject({ tier: 'none', access: 'grace' });
      // Straight back: refused for a month.
      const back = await inUse(buy(first.a, 'google', 'sync_family', token, true));
      expect(back.movableAt! - Date.now()).toBeGreaterThan(29 * 86_400_000);
      expect((await entitlement(second.a)).tier).toBe('family');
    });

    it('a deleted family’s purchase comes back with a restore, checked with the store again', async () => {
      const { a } = await pairedFamily(base);
      const token = googlePurchase(a, 'sync_family');
      await buy(a, 'google', 'sync_family', token);
      await db`delete from families where id = ${a.familyId}`;
      expect(await db`select 1 from purchases where id like 'google:%' and family_id = ${a.familyId}`).toHaveLength(0);
      const later = await pairedFamily(base);
      await ageFamily(later.a, 30);
      expect((await buy(later.a, 'google', 'sync_family', token)).tier).toBe('family');
    });

    it('refuses pending, cancelled and unknown purchases, and products sent as the wrong kind', async () => {
      const { a } = await pairedFamily(base);
      // Paid with cash at a shop: not through yet, and said so by a flag, not only in words.
      const pending = await buy(a, 'google', 'sync_family', googlePurchase(a, 'sync_family', 2)).catch((e: unknown) => e);
      expect(pending).toMatchObject({ status: 409, body: { purchasePending: true } });
      // Cancelled: refused, and consumed, so the account can buy again.
      const cancelled = googlePurchase(a, 'sync_family', 1);
      await expectStatus(buy(a, 'google', 'sync_family', cancelled), 403);
      expect(playPurchases.get(cancelled)!.consumptionState).toBe(1);
      await expectStatus(buy(a, 'google', 'sync_family', 'nobody-knows'), 403);
      await expectStatus(buy(a, 'google', 'sync_backup', googlePurchase(a, 'sync_family')), 403);
      const familyToken = googlePurchase(a, 'sync_family');
      playPurchases.get(familyToken)!.anyProduct = true;
      await expectStatus(buy(a, 'google', 'sync_backup', familyToken), 403);
      await buy(a, 'google', 'sync_family', familyToken);
      await expectStatus(buy(a, 'google', 'sync_unlock', 'x'), 400);
    });

    it('deletes families no phone has synced for a year, after waking them in the last month', async () => {
      const { a } = await pairedFamily(base);
      expect((await entitlement(a)).inactiveDays).toBe(365);
      const day = 86_400_000;
      const quiet = (days: number) => db`update families set last_active_at = ${new Date(Date.now() - days * day)} where id = ${a.familyId}`;
      const lastActive = async () => ((await db`select last_active_at from families where id = ${a.familyId}`)[0]!.last_active_at as Date).getTime();
      // A pull counts as syncing.
      await quiet(200);
      await a.pull();
      expect(Date.now() - (await lastActive())).toBeLessThan(60_000);
      // Month 11: the phones are woken, once a week rather than every hour.
      await quiet(340);
      expect(await hosted.get(Housekeeping).run()).toMatchObject({ pinged: 1, deleted: 0 });
      expect(await hosted.get(Housekeeping).run()).toMatchObject({ pinged: 0, deleted: 0 });
      // A year: gone, with everything it had. A self-hosted server never does this.
      await quiet(366);
      expect(await app.get(Housekeeping).run()).toMatchObject({ pinged: 0, deleted: 0 });
      expect(await hosted.get(Housekeeping).run()).toMatchObject({ deleted: 1 });
      expect(await db`select 1 from families where id = ${a.familyId}`).toHaveLength(0);
      await expectStatus(a.login(), 404);
    });

    it("one inactive family that can't be deleted doesn't keep the others", async () => {
      const [{ a }, { a: b }] = await Promise.all([pairedFamily(base), pairedFamily(base)]);
      const ids = [a.familyId, b.familyId];
      await db`update families set last_active_at = ${new Date(Date.now() - 366 * 86_400_000)} where id in ${db(ids)}`;
      const families = hosted.get(FamiliesService);
      const spy = vi.spyOn(families, 'delete').mockRejectedValueOnce(new Error('Unknown family'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // The first fails, the second still goes, and the first goes next hour.
        expect(await hosted.get(Housekeeping).run()).toMatchObject({ deleted: 1 });
        expect(await db`select id from families where id in ${db(ids)}`).toHaveLength(1);
        expect(await hosted.get(Housekeeping).run()).toMatchObject({ deleted: 1 });
        expect(await db`select id from families where id in ${db(ids)}`).toHaveLength(0);
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
    });

    it('a Google refund lowers the limit, with 48 hours of grace, and is consumed (checked hourly)', async () => {
      const { a, b } = await pairedFamily(base);
      await ageFamily(a, 30);
      const token = googlePurchase(a, 'sync_family');
      await buy(a, 'google', 'sync_family', token);
      voided.push(token);
      expect(await hosted.get(Housekeeping).run()).toMatchObject({ refunds: 1 });
      expect((await entitlement(a)).devices.map((d) => d.access)).toEqual(['grace', 'grace']);
      expect(playPurchases.get(token)!.consumptionState).toBe(1);
      await db`update families set limit_lowered_at = limit_lowered_at - interval '3 days' where id = ${a.familyId}`;
      expect((await entitlement(b)).access).toBe('readOnly');
      await expectStatus(buy(a, 'google', 'sync_family', token), 403);
      voided.length = 0;
    });

    it('a Google refund a device sends (never listed as voided: license testers) is revoked there too', async () => {
      const { a, b } = await pairedFamily(base);
      await ageFamily(a, 30);
      const token = googlePurchase(a, 'sync_family');
      await buy(a, 'google', 'sync_family', token);
      // Refunded; the device moved to a new family meanwhile and tries a restore there.
      playPurchases.get(token)!.purchaseState = 1;
      const c = new TestClient(base);
      await c.createFamily();
      await expectStatus(buy(c, 'google', 'sync_family', token, true), 403);
      expect(playPurchases.get(token)!.consumptionState).toBe(1);
      expect((await entitlement(a)).devices.map((d) => d.access)).toEqual(['grace', 'grace']);
      expect((await entitlement(b)).tier).toBe('none');
    });

    it('the admin command pays a Google order back and ends what it unlocked, also for one refunded in Play Console', async () => {
      const lines: string[] = [];
      const refund = (order: string) => runAdmin(hosted.get(DB), hosted.get(Entitlements), hosted.get(PurchasesService), ['refund', order], (l) => lines.push(l));
      const bought = async (orderId: string, over: object = {}) => {
        const { a } = await pairedFamily(base);
        await ageFamily(a, 30);
        const token = googlePurchase(a, 'sync_family');
        await buy(a, 'google', 'sync_family', token);
        playOrders.set(orderId, { state: 'PROCESSED', purchaseToken: token, product: 'sync_family', ...over });
        return { a, token };
      };
      refundsAsked.length = 0;

      const one = await bought('GPA.1111-1111-1111-11111');
      await refund('GPA.1111-1111-1111-11111');
      expect(refundsAsked).toEqual(['GPA.1111-1111-1111-11111:refund?revoke=true']);
      expect(lines).toEqual(['Paid the order back.', expect.stringContaining(one.a.familyId)]);
      expect(await entitlement(one.a)).toMatchObject({ tier: 'none', access: 'grace' });
      expect(playPurchases.get(one.token)!.consumptionState).toBe(1);
      // Again: nothing is paid twice.
      await refund('GPA.1111-1111-1111-11111');
      expect(refundsAsked).toHaveLength(1);
      expect(lines.at(-1)).toBe('No family had this purchase any more.');

      // Refunded in Play Console, never listed as voided.
      const two = await bought('GPA.2222-2222-2222-22222', { state: 'REFUNDED' });
      playPurchases.get(two.token)!.purchaseState = 1;
      expect(await hosted.get(Housekeeping).run()).toMatchObject({ refunds: 0 });
      expect((await entitlement(two.a)).tier).toBe('family');
      await refund('GPA.2222-2222-2222-22222');
      expect((await entitlement(two.a)).tier).toBe('none');

      // Google still calls it valid: the family keeps it until it doesn't.
      const three = await bought('GPA.3333-3333-3333-33333', { stuck: true });
      await expect(refund('GPA.3333-3333-3333-33333')).rejects.toThrow('Run this again');
      expect((await entitlement(three.a)).tier).toBe('family');
      expect(playPurchases.get(three.token)!.consumptionState).toBe(0);

      // Not one to refund: nothing is asked of Google.
      const four = await bought('GPA.4444-4444-4444-44444', { state: 'PENDING_REFUND' });
      await bought('GPA.5555-5555-5555-55555', { product: 'something_else' });
      for (const order of ['GPA.4444-4444-4444-44444', 'GPA.5555-5555-5555-55555', 'GPA.9999-9999-9999-99999', 'GPA.1/../x', '']) await expect(refund(order), order).rejects.toThrow(AdminError);
      expect((await entitlement(four.a)).tier).toBe('family');
      expect(refundsAsked).toHaveLength(2);
    });

    it('App Store purchases are checked by their signature; refunds arrive as notifications', async () => {
      const { a, b } = await pairedFamily(base);
      await ageFamily(a, 30);
      const family = appleTransaction(a, 'sync_family');
      expect(await buy(a, 'apple', 'sync_family', family)).toMatchObject({ access: 'paid', tier: 'family' });
      expect((await entitlement(b)).access).toBe('paid');

      await expectStatus(buy(a, 'apple', 'sync_backup', appleTransaction(a, 'sync_backup', { environment: 'Sandbox' })), 403);
      await expectStatus(buy(a, 'apple', 'sync_backup', appleTransaction(a, 'sync_backup', { bundleId: 'com.other' })), 403);
      await expectStatus(buy(a, 'apple', 'sync_backup', appleTestSigner().sign({})), 403);

      const notify = (type: string, transaction: string) =>
        fetch(`${base}/v1/purchases/apple/notifications`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ signedPayload: apple.sign({ notificationType: type, data: { signedTransactionInfo: transaction } }) }),
        });
      expect((await notify('REFUND', family)).status).toBe(200);
      expect(await entitlement(b)).toMatchObject({ tier: 'none', access: 'grace' });
      expect((await notify('REFUND_REVERSED', family)).status).toBe(200);
      expect((await entitlement(b)).access).toBe('paid');
      // Unsigned or foreign notifications are refused.
      const forged = await fetch(`${base}/v1/purchases/apple/notifications`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signedPayload: appleTestSigner().sign({ notificationType: 'REFUND', data: { signedTransactionInfo: family } }) }),
      });
      expect(forged.status).toBe(400);
      expect((await entitlement(a)).tier).toBe('family');
    });

    it('the test store unlocks without a payment, only where the server allows it', async () => {
      const info = async (server: string) => ((await (await fetch(`${server}/v1/info`)).json()) as { testPurchases: boolean }).testPurchases;
      expect(await info(base)).toBe(true);
      expect(await info(url)).toBe(false);
      const { a, b } = await pairedFamily(base);
      await ageFamily(a, 30);
      const token = `test-${randomUUID()}`;
      expect(await buy(a, 'test', 'sync_backup', token)).toMatchObject({ access: 'paid', tier: 'backup' });
      expect((await buy(b, 'test', 'sync_family_upgrade', `test-${randomUUID()}`)).devices.map((d) => d.access)).toEqual(['paid', 'paid']);
      await expectStatus(buy(a, 'test', 'sync_backup', 'made-up'), 403);
      // The upgrade alone is Family.
      const refunded = await a.request<EntitlementResponse>('POST', '/v1/purchases/test/refund', { token });
      expect(refunded.tier).toBe('family');
    });

    it('the admin command grants Backup or Family without a payment, and takes it back', async () => {
      const { a, b } = await pairedFamily(base);
      await ageFamily(a, 30);
      const lines: string[] = [];
      const admin = (...args: string[]) => runAdmin(hosted.get(DB), hosted.get(Entitlements), hosted.get(PurchasesService), args, (l) => lines.push(l));
      await admin('grant', a.familyId, 'family');
      expect((await entitlement(a)).devices.map((d) => d.access)).toEqual(['paid', 'paid']);
      await write(b);
      await admin('status', a.familyId);
      expect(lines.join('\n')).toContain('Tier: family, 2 of 10 devices');
      await admin('revoke-grants', a.familyId);
      expect(lines.at(-1)).toBe('Revoked 1 grant.');
      // Like a refund: the devices over the lower limit get their 48 hours.
      const after = await entitlement(a);
      expect(after.tier).toBe('none');
      expect(after.devices.map((d) => d.access)).toEqual(['grace', 'grace']);
      await admin('revoke-grants', a.familyId);
      expect(lines.at(-1)).toBe('Revoked 0 grants.');
      await expect(admin('grant', randomUUID(), 'family')).rejects.toThrow(AdminError);
      await expect(admin('grant', a.familyId, 'slot')).rejects.toThrow(AdminError);
      await expect(admin('nonsense')).rejects.toThrow(AdminError);
    });

    it('stops photo uploads at 2 GB per family', async () => {
      const { a } = await pairedFamily(base);
      await db`insert into blobs (id, family_id, size, created_at) values (${randomUUID()}, ${a.familyId}, ${2 * 1024 ** 3 - 10}, ${Date.now()})`;
      await expectStatus(a.uploadFile(new Uint8Array(100)), 403);
      expect((await entitlement(a)).photoBytes).toBe(2 * 1024 ** 3 - 10);
    });
  });

  describe('bodies before a session', () => {
    it('refuses a body on a member route without a valid session, before reading it', async () => {
      const big = 'x'.repeat(8 * 1024 * 1024);
      for (const authorization of [undefined, 'Bearer not-a-token']) {
        const res = await fetch(`${url}/v1/sync/push`, { method: 'POST', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: big });
        expect(res.status).toBe(401);
      }
      const blob = await fetch(`${url}/v1/blobs/${randomUUID()}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(1024 * 1024) });
      expect(blob.status).toBe(401);
    });

    it('caps bodies on the open routes, with or without a length', async () => {
      const body = JSON.stringify({ pad: 'x'.repeat(OPEN_BODY_LIMIT) });
      const sized = await fetch(`${url}/v1/auth/challenge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      expect(sized.status).toBe(413);
      // Chunked: no content-length, counted as it arrives.
      const chunked = await fetch(`${url}/v1/families`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode(body)), c.close()) }),
        duplex: 'half',
      } as RequestInit);
      expect(chunked.status).toBe(413);
      // Small ones still reach the route (and fail its own validation).
      expect((await fetch(`${url}/v1/auth/challenge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(400);
    });

    it('caps member bodies by route, and takes raw bytes only for photos', async () => {
      const { a } = await pairedFamily();
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${a.token}` };
      const body = JSON.stringify({ pad: 'x'.repeat(OPEN_BODY_LIMIT) });
      expect((await fetch(`${url}/v1/invites`, { method: 'POST', headers, body })).status).toBe(413);
      const chunked = await fetch(`${url}/v1/push/token`, {
        method: 'PUT',
        headers,
        body: new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode(body)), c.close()) }),
        duplex: 'half',
      } as RequestInit);
      expect(chunked.status).toBe(413);
      const raw = await fetch(`${url}/v1/keys/grant`, { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream' }, body: new Uint8Array(1024) });
      expect(raw.status).toBe(415);
      // A push may still be large.
      const notes = Array.from({ length: 20 }, () => a.seal('log', randomUUID(), { note: 'x'.repeat(10_000) }));
      expect((await a.push(notes)).accepted).toHaveLength(20);
    });

    it('lets members and the recovery key through as before', async () => {
      const { a } = await pairedFamily();
      expect((await a.push([a.seal('log', randomUUID(), {})])).accepted).toHaveLength(1);
    });
  });

  describe('rate limits', () => {
    it('answers 429 past the limit, per client IP as told by a trusted proxy', async () => {
      const limited = await createApp({
        databaseUrl: ADMIN_URL.replace(/\/[^/]+$/, `/${dbName}`),
        port: 0,
        mode: 'self',
        migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
        blobs: { kind: 'disk', dir: blobDir },
        push: { kind: 'none' },
        rateLimit: true,
        trustProxy: 'loopback',
        stores: { google: null, apple: null, test: false },
      });
      try {
        await limited.listen({ port: 0, host: '127.0.0.1' });
        const base = (await limited.getUrl()).replace('[::1]', '127.0.0.1');
        const challenge = (ip: string) =>
          fetch(`${base}/v1/auth/challenge`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: '{}' });
        for (let i = 0; i < 30; i++) expect((await challenge('203.0.113.1')).status).toBe(400);
        const refused = await challenge('203.0.113.1');
        expect(refused.status).toBe(429);
        expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
        // Another client behind the same proxy isn't affected.
        expect((await challenge('203.0.113.2')).status).toBe(400);
        // Other routes have their own budget.
        expect((await fetch(`${base}/v1/info`, { headers: { 'x-forwarded-for': '203.0.113.1' } })).status).toBe(200);

        // Live sockets: upgrades skip Fastify's hooks, so the gateway counts them per client IP itself.
        const open = (ip: string) =>
          new Promise<number>((resolve) => {
            const ws = new WsClient(`${base.replace(/^http/, 'ws')}/v1/live?token=x`, { headers: { 'x-forwarded-for': ip } });
            ws.on('close', (code) => resolve(code));
            ws.on('error', () => {});
          });
        for (let i = 0; i < 30; i++) expect(await open('203.0.113.7')).toBe(4401); // through the limit, then no session
        expect(await open('203.0.113.7')).toBe(1013);
        expect(await open('203.0.113.8')).toBe(4401);
      } finally {
        await limited.close();
      }
    });
  });
});
