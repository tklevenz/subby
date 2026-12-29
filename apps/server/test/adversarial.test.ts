import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsClient } from 'ws';
import {
  RECOVERY_SIGNER,
  appendEntry,
  newIdentity,
  newRecoveryWords,
  newSymmetricKey,
  recoveryIdentity,
  seal,
  sign,
  toBase64,
  verifyDeviceLog,
  type DeviceLogEntry,
} from '@subby/shared/crypto';
import { HOSTED_PHOTO_BYTES, PRODUCTS, TRIAL_MS, authMessage, claimKeyOf, claimMac } from '@subby/shared/sync';
import { createApp } from '../src/app';
import type { Config } from '../src/config';
import { OPEN_BODY_LIMIT } from '../src/common/bodyGate';
import { LIVE_LIMIT } from '../src/common/rateLimit';
import { appleTestSigner } from './appleCerts';
import { HttpError, TestClient } from './client';

/**
 * Repeatable adversarial security regression suite for Subby Sync (`apps/server`).
 *
 * Exercises auth & role isolation, cross-tenant boundaries, cryptographic device-log invariants, hosted payment &
 * Apple JWS defenses, blob ownership/quota races, WebSocket limits, proxy-header handling, and log hygiene against
 * the real NestJS/Fastify server on a throwaway Postgres database.
 */
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://subby:subby@localhost:54329/subby';
const dbName = `kl_adv_${randomUUID().replace(/-/g, '')}`;
const dbUrl = ADMIN_URL.replace(/\/[^/]+$/, `/${dbName}`);
const blobDir = mkdtempSync(join(tmpdir(), 'kl-adv-blobs-'));
const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {}, connect_timeout: 3 });
const reachable = await admin`select 1`.then(
  () => true,
  () => false,
);
if (!reachable) console.warn('\n⚠ Server adversarial tests SKIPPED: no Postgres. Run `pnpm --filter @subby/server db:up`.\n');

const apple = appleTestSigner();
const untrustedApple = appleTestSigner();
const noMarkerApple = appleTestSigner({ markers: false });

const baseConfig = (over: Partial<Config> = {}): Config => ({
  databaseUrl: dbUrl,
  port: 0,
  mode: 'hosted',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  blobs: { kind: 'disk', dir: blobDir },
  push: { kind: 'none' },
  rateLimit: false,
  trustProxy: false,
  stores: {
    google: null,
    apple: { bundleId: 'baby.subby.app', roots: [apple.rootPem], allowSandbox: false },
    test: false,
  },
  ...over,
});

const expectStatus = async (promise: Promise<unknown>, status: number) => {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
  return err as HttpError;
};

/** Sends raw HTTP bytes over a TCP socket and returns the HTTP status once headers arrive. */
function rawHttp(base: string, payload: string, ms = 3000): Promise<{ status: number; head: string }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    let data = '';
    const timer = setTimeout(() => (socket.destroy(), reject(new Error('Timed out waiting for response head'))), ms);
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) return;
      clearTimeout(timer);
      socket.destroy();
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1]), head: data.slice(0, end) });
    });
    socket.on('error', (e) => (clearTimeout(timer), reject(e)));
    socket.write(payload);
  });
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

describe.skipIf(!reachable)('adversarial security', () => {
  let app: Awaited<ReturnType<typeof createApp>>;
  let url = '';
  let db: postgres.Sql;

  beforeAll(async () => {
    await admin.unsafe(`create database ${dbName}`);
    db = postgres(dbUrl, { max: 2, onnotice: () => {} });
    app = await createApp(baseConfig());
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.end();
    rmSync(blobDir, { recursive: true, force: true });
  });

  const newFamily = async () => {
    const c = new TestClient(url);
    await c.createFamily();
    return c;
  };

  async function pairedFamily() {
    const a = await newFamily();
    const b = new TestClient(url);
    const { qr, secret } = await a.invite();
    await b.claim(qr);
    await (await a.reviewClaim(qr.i, secret)).approve();
    expect(await b.finishJoin(qr)).toBe(true);
    return { a, b };
  }

  async function recoverySession(owner: TestClient) {
    const words = newRecoveryWords();
    await owner.setRecovery(words);
    const rec = recoveryIdentity(words);
    const client = new TestClient(url);
    await client.login(rec, { recoverySignKey: toBase64(rec.sign.publicKey) });
    return { words, rec, client };
  }

  describe('1. authentication, role & cross-tenant isolation matrix', () => {
    it('rejects missing, malformed, unknown, and expired bearer tokens on every protected route', async () => {
      const a = await newFamily();
      // Create a session token and immediately expire it in Postgres.
      const { token: expiredToken } = await a.login();
      await db`update sessions set expires_at = now() - interval '1 minute' where device_id = ${a.deviceId}`;
      // Refresh active token so `a` stays usable if needed.
      await a.login();

      const badHeaders: (string | undefined)[] = [
        undefined,
        'Basic dXNlcjpwYXNz',
        'Bearer short',
        `Bearer ${'!'.repeat(43)}`,
        `Bearer ${randomBytes(32).toString('base64url')}`,
        `Bearer ${expiredToken}`,
      ];

      const id = randomUUID();
      const routes: { method: string; path: string; body?: string; contentType?: string }[] = [
        { method: 'GET', path: '/v1/families/me/log' },
        { method: 'POST', path: '/v1/families/me/log', body: '{}' },
        { method: 'POST', path: '/v1/families/me/log/restore', body: '{}' },
        { method: 'DELETE', path: '/v1/families/me' },
        { method: 'GET', path: '/v1/keys' },
        { method: 'POST', path: '/v1/keys/grant', body: '{}' },
        { method: 'POST', path: '/v1/keys/rotate', body: '{}' },
        { method: 'POST', path: '/v1/invites', body: '{}' },
        { method: 'GET', path: `/v1/invites/${id}` },
        { method: 'POST', path: '/v1/sync/push', body: '{}' },
        { method: 'GET', path: '/v1/sync/pull' },
        { method: 'PUT', path: `/v1/blobs/${id}`, body: 'xxxx', contentType: 'application/octet-stream' },
        { method: 'GET', path: `/v1/blobs/${id}` },
        { method: 'PUT', path: '/v1/push/token', body: '{}' },
        { method: 'DELETE', path: '/v1/push/token' },
        { method: 'GET', path: '/v1/entitlement' },
        { method: 'POST', path: '/v1/purchases', body: '{}' },
      ];

      for (const route of routes) {
        for (const auth of badHeaders) {
          const headers: Record<string, string> = {};
          if (auth) headers.authorization = auth;
          if (route.body !== undefined) headers['content-type'] = route.contentType ?? 'application/json';
          const res = await fetch(`${url}${route.path}`, { method: route.method, headers, body: route.body });
          expect(res.status, `${route.method} ${route.path} with ${auth ?? 'no auth'}`).toBe(401);
        }
      }
    });

    it('restricts recovery-key sessions strictly to log read, add-only append, self-added grant, and family delete', async () => {
      const a = await newFamily();
      const ref = await a.uploadFile(new Uint8Array([1, 2, 3, 4]));
      const { qr } = await a.invite();
      const { rec, client: recovery } = await recoverySession(a);

      // Allowed: read log and own keys (`missing` must be empty for recovery sessions).
      const logRes = await recovery.request<{ entries: DeviceLogEntry[] }>('GET', '/v1/families/me/log');
      expect(logRes.entries.length).toBeGreaterThan(0);
      const keysRes = await recovery.request<{ missing: unknown[]; keys: unknown[] }>('GET', '/v1/keys');
      expect(keysRes.missing).toEqual([]);
      expect(keysRes.keys.length).toBeGreaterThan(0);

      // Forbidden on every DeviceGuard route.
      const forbidden: { method: string; path: string; body?: unknown; raw?: Uint8Array }[] = [
        { method: 'GET', path: '/v1/sync/pull' },
        { method: 'POST', path: '/v1/sync/push', body: { records: [] } },
        { method: 'GET', path: `/v1/blobs/${ref.id}` },
        { method: 'PUT', path: `/v1/blobs/${randomUUID()}`, raw: new Uint8Array([9, 9, 9]) },
        { method: 'POST', path: '/v1/invites', body: { inviteId: randomUUID(), claimHash: toBase64(new Uint8Array(32)) } },
        { method: 'GET', path: `/v1/invites/${qr.i}` },
        { method: 'PUT', path: '/v1/push/token', body: { token: 'fcm:token', platform: 'android' } },
        { method: 'DELETE', path: '/v1/push/token' },
        { method: 'GET', path: '/v1/entitlement' },
        { method: 'POST', path: '/v1/purchases', body: { store: 'apple', product: PRODUCTS.family, token: 'x' } },
        { method: 'POST', path: '/v1/keys/rotate', body: {} },
        { method: 'POST', path: '/v1/families/me/log/restore', body: { entries: [] } },
      ];
      for (const req of forbidden) {
        const res = await fetch(`${url}${req.path}`, {
          method: req.method,
          headers: {
            authorization: `Bearer ${recovery.token}`,
            ...(req.raw ? { 'content-type': 'application/octet-stream' } : req.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: req.raw ? (req.raw as Uint8Array<ArrayBuffer>) : req.body !== undefined ? JSON.stringify(req.body) : undefined,
        });
        expect(res.status, `recovery ${req.method} ${req.path}`).toBe(403);
      }

      // Forbidden on live WebSocket.
      const ws = new WsClient(`${url.replace(/^http/, 'ws')}/v1/live`, { headers: { authorization: `Bearer ${recovery.token}` } });
      const wsCode = await new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
      expect(wsCode).toBe(4401);

      // Forbidden from granting keys to an existing member it didn't add, or to itself.
      await expectStatus(
        recovery.request('POST', '/v1/keys/grant', { recipient: a.deviceId, keys: [{ epoch: 1, sealed: toBase64(new Uint8Array(32)) }] }),
        403,
      );
      await expectStatus(
        recovery.request('POST', '/v1/keys/grant', { recipient: RECOVERY_SIGNER, keys: [{ epoch: 1, sealed: toBase64(new Uint8Array(32)) }] }),
        403,
      );

      // Forbidden from appending `remove` or `setRecovery` entries to the device log.
      const removeAttempt = appendEntry(a.state, a.log.length, { id: RECOVERY_SIGNER, keys: rec }, { type: 'remove', deviceId: a.deviceId }, Date.now());
      await expectStatus(recovery.request('POST', '/v1/families/me/log', { entry: removeAttempt }), 400);
      const otherRec = newIdentity();
      const setRecAttempt = appendEntry(
        a.state,
        a.log.length,
        { id: RECOVERY_SIGNER, keys: rec },
        { type: 'setRecovery', deviceId: RECOVERY_SIGNER, keys: { sign: otherRec.sign.publicKey, box: otherRec.box.publicKey } },
        Date.now(),
      );
      await expectStatus(recovery.request('POST', '/v1/families/me/log', { entry: setRecAttempt }), 400);
    });

    it('enforces strict cross-tenant isolation across families (invites, blobs, keys, records, log)', async () => {
      const a = await newFamily();
      const b = await newFamily();

      const photoBytes = new Uint8Array(512).fill(42);
      const ref = await a.uploadFile(photoBytes);
      const recId = randomUUID();
      await a.push([a.seal('log', recId, { secret: 'family-a' }, { blobs: [ref.id] })]);
      const { qr } = await a.invite();

      // Family B cannot view Family A's invite, read/overwrite Family A's blob, or pull Family A's records.
      await expectStatus(b.request('GET', `/v1/invites/${qr.i}`), 404);
      await expectStatus(b.downloadFile(ref), 404);

      const overwriteRes = await fetch(`${url}/v1/blobs/${ref.id}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${b.token}`, 'content-type': 'application/octet-stream' },
        body: new Uint8Array([0, 1, 2, 3]),
      });
      expect(overwriteRes.status).toBe(409);
      // Family A's blob bytes remain intact.
      expect(await a.downloadFile(ref)).toEqual(photoBytes);

      // Family B cannot steal/delete Family A's blob by listing its id on a Family B record and deleting it.
      const bRecId = randomUUID();
      await b.push([b.seal('log', bRecId, { note: 'b' }, { blobs: [ref.id], updatedAt: 10 })]);
      await b.push([b.seal('log', bRecId, null, { deleted: true, updatedAt: 20 })]);
      expect(await a.downloadFile(ref)).toEqual(photoBytes);

      // Family B cannot grant keys to Family A's device, nor remove Family A's device on Family B's log.
      await expectStatus(
        b.request('POST', '/v1/keys/grant', { recipient: a.deviceId, keys: [{ epoch: 1, sealed: toBase64(seal(a.identity.box.publicKey, b.familyKeys.get(1)!)) }] }),
        400,
      );
      await expectStatus(b.append({ type: 'remove', deviceId: a.deviceId }), 400);

      // Family B pulling gets zero of Family A's records.
      const bPulled = await b.pull();
      expect(bPulled.some((p) => p.record.id === recId)).toBe(false);
    });

    it('immediately locks out a removed device across HTTP sessions, pre-issued challenges, and live WebSockets', async () => {
      const { a, b } = await pairedFamily();
      const staleToken = b.token;
      const live = await b.live();
      // Issue a challenge for B *before* A removes B.
      const { challenge } = await b.request<{ challenge: string }>('POST', '/v1/auth/challenge', { deviceId: b.deviceId }, '');

      await a.removeDevice(b.deviceId);

      // Open live socket is closed with 4401.
      const until = Date.now() + 2000;
      while (live.closeCode() !== 4401 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      expect(live.closeCode()).toBe(4401);

      // Old session token is immediately invalid on HTTP and WS.
      await expectStatus(b.request('GET', '/v1/sync/pull', undefined, staleToken), 401);
      await expectStatus(b.request('GET', '/v1/keys', undefined, staleToken), 401);
      const ws = new WsClient(`${url.replace(/^http/, 'ws')}/v1/live`, { headers: { authorization: `Bearer ${staleToken}` } });
      expect(await new Promise<number>((r) => ws.once('close', (c) => r(c)))).toBe(4401);

      // Pre-removal challenge cannot be redeemed for a new session, and no new challenge is issued.
      await expectStatus(
        b.request('POST', '/v1/auth/verify', { challenge, signature: toBase64(sign(b.identity, authMessage(challenge))) }, ''),
        401,
      );
      await expectStatus(b.request('POST', '/v1/auth/challenge', { deviceId: b.deviceId }, ''), 404);
    });
  });

  describe('2. cryptographic, device-log & invite state-machine defenses', () => {
    it('rejects malformed, cross-signed, X25519-only, reserved-id, and out-of-order device-log entries', async () => {
      const { a, b } = await pairedFamily();
      const newcomer = newIdentity();

      // Cross-signing: A submits a valid entry signed by B.
      const signedByB = appendEntry(
        a.state,
        a.log.length,
        { id: b.deviceId, keys: b.identity },
        { type: 'add', deviceId: randomUUID(), keys: { sign: newcomer.sign.publicKey, box: newcomer.box.publicKey } },
        Date.now(),
      );
      await expectStatus(a.request('POST', '/v1/families/me/log', { entry: signedByB }), 403);

      // Appending `epoch` or `create` on `/v1/families/me/log` is refused.
      const fakeEpoch = appendEntry(
        a.state,
        a.log.length,
        { id: a.deviceId, keys: a.identity },
        { type: 'epoch', deviceId: a.deviceId, familyKey: { epoch: 2, key: newSymmetricKey() }, closedSeq: 0 },
        Date.now(),
      );
      await expectStatus(a.request('POST', '/v1/families/me/log', { entry: fakeEpoch }), 400);
      await expectStatus(a.request('POST', '/v1/families/me/log', { entry: a.log[0] }), 400);
      await expectStatus(a.request('POST', '/v1/families/me/log/restore', { entries: [a.log[0]] }), 400);

      // X25519-only (32-byte) boxKey is refused (post-quantum X-Wing required).
      const x25519Only = appendEntry(
        a.state,
        a.log.length,
        { id: a.deviceId, keys: a.identity },
        { type: 'add', deviceId: randomUUID(), keys: { sign: newcomer.sign.publicKey, box: randomBytes(32) } },
        Date.now(),
      );
      await expectStatus(a.request('POST', '/v1/families/me/log', { entry: x25519Only }), 400);

      // Reserved `recovery` device id on `add` is refused.
      const reservedAdd = appendEntry(
        a.state,
        a.log.length,
        { id: a.deviceId, keys: a.identity },
        { type: 'add', deviceId: RECOVERY_SIGNER, keys: { sign: newcomer.sign.publicKey, box: newcomer.box.publicKey } },
        Date.now(),
      );
      await expectStatus(a.request('POST', '/v1/families/me/log', { entry: reservedAdd }), 400);

      // Skipped index and forged signature are refused.
      const skipped = appendEntry(
        a.state,
        a.log.length + 1,
        { id: a.deviceId, keys: a.identity },
        { type: 'add', deviceId: randomUUID(), keys: { sign: newcomer.sign.publicKey, box: newcomer.box.publicKey } },
        Date.now(),
      );
      await expectStatus(a.request('POST', '/v1/families/me/log', { entry: skipped }), 400);

      const good = appendEntry(
        a.state,
        a.log.length,
        { id: a.deviceId, keys: a.identity },
        { type: 'add', deviceId: randomUUID(), keys: { sign: newcomer.sign.publicKey, box: newcomer.box.publicKey } },
        Date.now(),
      );
      await expectStatus(a.request('POST', '/v1/families/me/log', { entry: { ...good, at: good.at + 5 } }), 400);
    });

    it('enforces rotation recipient completeness, closedSeq freshness, and grant non-overwrite', async () => {
      const { a, b } = await pairedFamily();
      const words = newRecoveryWords();
      await a.setRecovery(words);
      await b.refresh();

      // Push a record so family seq advances to 1.
      await b.push([b.seal('log', randomUUID(), { v: 1 })]);

      const nextKey = newSymmetricKey();
      // Stale closedSeq (0 instead of 1) -> 409.
      const staleEntry = appendEntry(
        a.state,
        a.log.length,
        { id: a.deviceId, keys: a.identity },
        { type: 'epoch', deviceId: a.deviceId, familyKey: { epoch: 2, key: nextKey }, closedSeq: 0 },
        Date.now(),
      );
      const completeSealed = {
        [a.deviceId]: toBase64(seal(a.identity.box.publicKey, nextKey)),
        [b.deviceId]: toBase64(seal(b.identity.box.publicKey, nextKey)),
        [RECOVERY_SIGNER]: toBase64(seal(a.state!.recovery!.boxKey, nextKey)),
      };
      await expectStatus(a.request('POST', '/v1/keys/rotate', { entry: staleEntry, sealed: completeSealed }), 409);

      // Correct closedSeq (1), but omitting the recovery key or B -> 400.
      const freshEntry = appendEntry(
        a.state,
        a.log.length,
        { id: a.deviceId, keys: a.identity },
        { type: 'epoch', deviceId: a.deviceId, familyKey: { epoch: 2, key: nextKey }, closedSeq: 1 },
        Date.now(),
      );
      const missingRecovery = { [a.deviceId]: completeSealed[a.deviceId], [b.deviceId]: completeSealed[b.deviceId] };
      await expectStatus(a.request('POST', '/v1/keys/rotate', { entry: freshEntry, sealed: missingRecovery }), 400);
      const withExtra = { ...completeSealed, [randomUUID()]: completeSealed[a.deviceId] };
      await expectStatus(a.request('POST', '/v1/keys/rotate', { entry: freshEntry, sealed: withExtra }), 400);

      // Granting an already-present epoch with garbage ciphertext must not overwrite the real sealed key.
      const beforeKeys = await b.request<{ keys: { epoch: number; sealed: string }[] }>('GET', '/v1/keys');
      const originalSealed = beforeKeys.keys.find((k) => k.epoch === 1)!.sealed;
      await a.request('POST', '/v1/keys/grant', { recipient: b.deviceId, keys: [{ epoch: 1, sealed: toBase64(randomBytes(64)) }] });
      const afterKeys = await b.request<{ keys: { epoch: number; sealed: string }[] }>('GET', '/v1/keys');
      expect(afterKeys.keys.find((k) => k.epoch === 1)!.sealed).toBe(originalSealed);
    });

    it('allows only one winner in a concurrent invite claim race and rejects mutated or expired claims', async () => {
      const a = await newFamily();
      const { qr, secret } = await a.invite();

      // Mutated claimKey -> 404.
      const badKey = new Uint8Array(claimKeyOf(secret));
      badKey[0] ^= 0xff;
      const attacker = new TestClient(url);
      await expectStatus(
        attacker.request(
          'POST',
          `/v1/invites/${qr.i}/claim`,
          {
            claimKey: toBase64(badKey),
            deviceId: attacker.deviceId,
            signKey: toBase64(attacker.identity.sign.publicKey),
            boxKey: toBase64(attacker.identity.box.publicKey),
            mac: claimMac(secret, attacker.deviceId, attacker.identity.sign.publicKey, attacker.identity.box.publicKey),
          },
          '',
        ),
        404,
      );

      // 5 concurrent claimants racing the same valid QR secret: exactly 1 succeeds, 4 get 409.
      const racers = Array.from({ length: 5 }, () => new TestClient(url));
      const results = await Promise.all(
        racers.map((r) =>
          r.claim(qr).then(
            () => 200,
            (e: unknown) => (e instanceof HttpError ? e.status : 0),
          ),
        ),
      );
      expect(results.sort()).toEqual([200, 409, 409, 409, 409]);

      // Expired invite cannot be claimed and reports `expired` status.
      const { qr: expiredQr, secret: expiredSecret } = await a.invite();
      await db`update invites set expires_at = now() - interval '1 minute' where id = ${expiredQr.i}`;
      await expectStatus(new TestClient(url).claim(expiredQr), 409);
      const status = await a.request<{ status: string }>('POST', `/v1/invites/${expiredQr.i}/status`, { claimKey: toBase64(claimKeyOf(expiredSecret)) }, '');
      expect(status.status).toBe('expired');
    });
  });

  describe('3. hosted payments, Apple JWS fuzzing & entitlement boundaries', () => {
    it('disables the test refund endpoint when TEST_PURCHASES=0', async () => {
      const a = await newFamily();
      await expectStatus(a.request('POST', '/v1/purchases/test/refund', { token: 'test-12345678' }), 404);
    });

    it('caps recovery-key over-limit additions to +1 and keeps over-limit devices readOnly without grace', async () => {
      const a = await newFamily();
      const words = newRecoveryWords();
      await a.setRecovery(words);
      // Grant a Backup purchase (limit 1) and push family past its trial and grace windows.
      await db`insert into purchases (id, store, kind, device_id, family_id) values (${`test:${randomUUID()}`}, 'test', 'backup', ${a.deviceId}, ${a.familyId})`;
      const old = new Date(Date.now() - TRIAL_MS - 7 * 24 * 3600_000);
      // Add a second removed device long ago so trialStartedOnJoin is false and trial ended.
      const pastDev = newIdentity();
      await a.append({ type: 'add', deviceId: randomUUID(), keys: { sign: pastDev.sign.publicKey, box: pastDev.box.publicKey } });
      await a.removeDevice(a.log.at(-1)!.deviceId);
      await db`update families set created_at = ${old} where id = ${a.familyId}`;
      await db`update devices set added_at = ${old} where family_id = ${a.familyId}`;

      // Normal member add is refused (409 familyFull).
      const blocked = newIdentity();
      const fullErr = await expectStatus(
        a.append({ type: 'add', deviceId: randomUUID(), keys: { sign: blocked.sign.publicKey, box: blocked.box.publicKey } }),
        409,
      );
      expect(fullErr.body).toMatchObject({ familyFull: true, deviceLimit: 1 });

      // First recovery addition is allowed (+1 over Backup's limit of 1), and lands as readOnly (402 on writes).
      const recovered = new TestClient(url);
      await recovered.recover(words);
      const ent = await recovered.request<{ access: string; graceEndsAt: number | null }>('GET', '/v1/entitlement');
      expect(ent.access).toBe('readOnly');
      expect(ent.graceEndsAt).toBeNull();
      await expectStatus(recovered.push([recovered.seal('log', randomUUID(), { x: 1 })]), 402);
      await expectStatus(recovered.uploadFile(new Uint8Array([1, 2, 3])), 402);

      // A SECOND recovery addition while still over the limit must be refused (409 familyFull).
      const secondRecovery = new TestClient(url);
      await expectStatus(secondRecovery.recover(words), 409);
    });

    it('rejects every malformed, algorithm-confused, untrusted, or sandbox Apple JWS with 4xx (never 500)', async () => {
      const a = await newFamily();
      const validTx = apple.sign({
        originalTransactionId: `tx-${randomUUID()}`,
        bundleId: 'baby.subby.app',
        productId: PRODUCTS.family,
        environment: 'Production',
      });
      const [validHead, validBody, validSig] = validTx.split('.') as [string, string, string];
      const parsedHeader = JSON.parse(Buffer.from(validHead, 'base64url').toString('utf8')) as { x5c: string[] };
      const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

      const badTokens: string[] = [
        'not-a-jwt',
        'only.two',
        'a.b.c.d',
        `${b64({ alg: 'none', x5c: parsedHeader.x5c })}.${validBody}.`,
        `${b64({ alg: 'HS256', x5c: parsedHeader.x5c })}.${validBody}.${validSig}`,
        `${b64({ alg: 'RS256', x5c: parsedHeader.x5c })}.${validBody}.${validSig}`,
        `${b64({ alg: 'ES256', x5c: [] })}.${validBody}.${validSig}`,
        `${b64({ alg: 'ES256', x5c: parsedHeader.x5c.slice(0, 2) })}.${validBody}.${validSig}`,
        `${b64({ alg: 'ES256', x5c: [...parsedHeader.x5c, parsedHeader.x5c[2]!] })}.${validBody}.${validSig}`,
        `${b64({ alg: 'ES256', x5c: [...parsedHeader.x5c].reverse() })}.${validBody}.${validSig}`,
        `${b64('not-an-object')}.${validBody}.${validSig}`,
        `${validHead}.${b64([1, 2, 3])}.${validSig}`,
        `${validHead}.${validBody}.AAAA`,
        `${validHead}.${b64({ originalTransactionId: 'tampered', bundleId: 'baby.subby.app', productId: PRODUCTS.family, environment: 'Production' })}.${validSig}`,
        // Untrusted root CA
        untrustedApple.sign({ originalTransactionId: 'u1', bundleId: 'baby.subby.app', productId: PRODUCTS.family, environment: 'Production' }),
        // Missing Apple StoreKit marker OIDs
        noMarkerApple.sign({ originalTransactionId: 'nm1', bundleId: 'baby.subby.app', productId: PRODUCTS.family, environment: 'Production' }),
        // Wrong bundleId
        apple.sign({ originalTransactionId: 'wb1', bundleId: 'com.evil.app', productId: PRODUCTS.family, environment: 'Production' }),
        // Sandbox rejected when allowSandbox=false
        apple.sign({ originalTransactionId: 'sb1', bundleId: 'baby.subby.app', productId: PRODUCTS.family, environment: 'Sandbox' }),
        // Wrong product
        apple.sign({ originalTransactionId: 'wp1', bundleId: 'baby.subby.app', productId: PRODUCTS.backup, environment: 'Production' }),
        // Already revoked
        apple.sign({ originalTransactionId: 'rv1', bundleId: 'baby.subby.app', productId: PRODUCTS.family, environment: 'Production', revocationDate: Date.now() }),
      ];

      for (const token of badTokens) {
        const purchaseRes = await fetch(`${url}/v1/purchases`, {
          method: 'POST',
          headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ store: 'apple', product: PRODUCTS.family, token }),
        });
        expect(purchaseRes.status, `purchase token ${token.slice(0, 30)}`).toBeGreaterThanOrEqual(400);
        expect(purchaseRes.status, `purchase token ${token.slice(0, 30)}`).toBeLessThan(500);

        const notifRes = await fetch(`${url}/v1/purchases/apple/notifications`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ signedPayload: token }),
        });
        // Validly signed Apple transactions that aren't REFUND/REVOKE notifications cleanly return 200 (ignored);
        // invalid signatures/structures return 400. Never 500.
        expect(notifRes.status, `notification token ${token.slice(0, 30)}`).toBeLessThan(500);
      }

      // Real production purchase works, and once refunded via signed notification, cannot be re-submitted.
      await a.request('POST', '/v1/purchases', { store: 'apple', product: PRODUCTS.family, token: validTx });
      const refundNotif = apple.sign({ notificationType: 'REFUND', data: { signedTransactionInfo: validTx } });
      await a.request('POST', '/v1/purchases/apple/notifications', { signedPayload: refundNotif }, '');
      await expectStatus(a.request('POST', '/v1/purchases', { store: 'apple', product: PRODUCTS.family, token: validTx }), 403);
    });
  });

  describe('4. blob ownership, case-folding & quota concurrency', () => {
    it('folds UUID case to prevent duplicate files and protects linked blobs from hijacking by another record', async () => {
      const a = await newFamily();
      const id = randomUUID().toLowerCase();
      const first = new Uint8Array(64).fill(11);

      const put1 = await fetch(`${url}/v1/blobs/${id.toUpperCase()}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/octet-stream' },
        body: first,
      });
      expect(put1.status).toBe(204);

      // Re-uploading the same UUID in lowercase is a conflict (409).
      const put2 = await fetch(`${url}/v1/blobs/${id}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/octet-stream' },
        body: new Uint8Array(64).fill(99),
      });
      expect(put2.status).toBe(409);

      // Link blob to record 1.
      const r1 = randomUUID();
      const r2 = randomUUID();
      await a.push([a.seal('log', r1, { photo: true }, { blobs: [id], updatedAt: 10 })]);
      // Record 2 tries to claim and then drop/delete record 1's blob: must not delete it.
      await a.push([a.seal('log', r2, { hijack: true }, { blobs: [id], updatedAt: 11 })]);
      await a.push([a.seal('log', r2, null, { deleted: true, updatedAt: 12 })]);

      const get = await fetch(`${url}/v1/blobs/${id}`, { headers: { authorization: `Bearer ${a.token}` } });
      expect(get.status).toBe(200);
      expect(new Uint8Array(await get.arrayBuffer())).toEqual(first);
    });

    it('prevents concurrent photo uploads from exceeding the 2 GB family quota', async () => {
      const { a, b } = await pairedFamily();
      const chunkBytes = 100_000;
      // Pre-fill existing blob usage to leave room for exactly 2 more uploads (200 KB).
      const prefillSize = HOSTED_PHOTO_BYTES - chunkBytes * 2 - 1024;
      await db`insert into blobs (id, family_id, size, created_at) values (${randomUUID()}, ${a.familyId}, ${prefillSize}, ${Date.now()})`;

      const payload = new Uint8Array(chunkBytes).fill(5);
      const uploads = [a, b, a, b, a].map((client) =>
        fetch(`${url}/v1/blobs/${randomUUID()}`, {
          method: 'PUT',
          headers: { authorization: `Bearer ${client.token}`, 'content-type': 'application/octet-stream' },
          body: payload,
        }).then((r) => r.status),
      );
      const statuses = await Promise.all(uploads);
      // Exactly 2 uploads fit in the remaining 200 KB; the others are rejected by either quota (403) or in-flight transfer slots (429).
      expect(statuses.filter((s) => s === 204)).toHaveLength(2);
      expect(statuses.every((s) => s === 204 || s === 403 || s === 429)).toBe(true);
      expect(statuses.some((s) => s === 403)).toBe(true);

      const [{ total }] = await db`select coalesce(sum(size), 0)::bigint as total from blobs where family_id = ${a.familyId}`;
      expect(Number(total)).toBeLessThanOrEqual(HOSTED_PHOTO_BYTES);
    });

    it('leaves zero orphan files on disk when blob uploads race family deletion', async () => {
      const a = await newFamily();
      const filesBefore = new Set(listFilesRecursive(blobDir));
      const ids = Array.from({ length: 4 }, () => randomUUID());
      const body = new Uint8Array(128_000).fill(3);

      const ops = [
        ...ids.map((id) =>
          fetch(`${url}/v1/blobs/${id}`, {
            method: 'PUT',
            headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/octet-stream' },
            body,
          }).then((r) => r.status),
        ),
        a.request('DELETE', '/v1/families/me').then(
          () => 204,
          (e: unknown) => (e instanceof HttpError ? e.status : 0),
        ),
      ];
      await Promise.all(ops);

      const filesAfter = listFilesRecursive(blobDir).filter((f) => !filesBefore.has(f));
      expect(filesAfter).toEqual([]);
    });
  });

  describe('5. HTTP parsing, proxy spoofing, WebSockets & error redaction', () => {
    it('ignores X-Forwarded-For spoofing when trustProxy=false, and trusts only configured proxies otherwise', async () => {
      const untrusted = await createApp(baseConfig({ rateLimit: true, trustProxy: false }));
      const trusted = await createApp(baseConfig({ rateLimit: true, trustProxy: 'loopback' }));
      await untrusted.listen({ port: 0, host: '127.0.0.1' });
      await trusted.listen({ port: 0, host: '127.0.0.1' });
      const uUrl = (await untrusted.getUrl()).replace('[::1]', '127.0.0.1');
      const tUrl = (await trusted.getUrl()).replace('[::1]', '127.0.0.1');
      try {
        // With trustProxy=false, rotating X-Forwarded-For cannot evade the 10-burst POST /v1/families limit.
        for (let i = 0; i < 10; i++) {
          const r = await fetch(`${uUrl}/v1/families`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.${i + 1}` },
            body: '{}',
          });
          expect(r.status).toBe(400);
        }
        const blocked = await fetch(`${uUrl}/v1/families`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.250' },
          body: '{}',
        });
        expect(blocked.status).toBe(429);

        // With trustProxy=loopback, spoofing the leftmost IP in `X-Forwarded-For: <spoofed>, <real-client>` cannot bypass limits.
        for (let i = 0; i < 10; i++) {
          const r = await fetch(`${tUrl}/v1/families`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.77` },
            body: '{}',
          });
          expect(r.status).toBe(400);
        }
        const spoofBlocked = await fetch(`${tUrl}/v1/families`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.222, 203.0.113.77' },
          body: '{}',
        });
        expect(spoofBlocked.status).toBe(429);
      } finally {
        await untrusted.close();
        await trusted.close();
      }
    });

    it('refuses ambiguous request framing (no smuggling past a proxy)', async () => {
      const h = 'POST /v1/families HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n';
      const ambiguous = [
        `${h}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /healthz HTTP/1.1\r\nHost: x\r\n\r\n`,
        `${h}Content-Length: 4\r\nContent-Length: 40\r\n\r\nabcd`,
        `${h}Content-Length: 4, 40\r\n\r\nabcd`,
        `${h}Transfer-Encoding: xchunked\r\n\r\n0\r\n\r\n`,
        `${h}Transfer-Encoding: chunked, identity\r\n\r\n0\r\n\r\n`,
        `${h}Transfer-Encoding : chunked\r\n\r\n0\r\n\r\n`,
        `${h}Transfer-Encoding:\r\n chunked\r\n\r\n0\r\n\r\n`,
        'POST /v1/families HTTP/1.1\nHost: x\nContent-Length: 0\n\n',
      ];
      for (const raw of ambiguous) expect((await rawHttp(url, raw)).status, JSON.stringify(raw.slice(h.length, h.length + 40))).toBe(400);
    });

    it('enforces Content-Type separation and chunked OPEN_BODY_LIMIT without crashing', async () => {
      const a = await newFamily();
      // Raw bytes with parameters on a JSON route -> 415.
      const rawOnJson = await fetch(`${url}/v1/sync/push`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/octet-stream; charset=utf-8' },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(rawOnJson.status).toBe(415);

      // JSON or empty body on PUT /v1/blobs/:id -> 400.
      const jsonOnBlob = await fetch(`${url}/v1/blobs/${randomUUID()}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'nope' }),
      });
      expect(jsonOnBlob.status).toBe(400);

      const emptyBlob = await fetch(`${url}/v1/blobs/${randomUUID()}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/octet-stream' },
        body: new Uint8Array(0),
      });
      expect(emptyBlob.status).toBe(400);

      // Oversized chunked body on an open route (> 64 KB) -> 413.
      const chunk = 'x'.repeat(OPEN_BODY_LIMIT + 1024);
      const req =
        `POST /v1/auth/challenge HTTP/1.1\r\nHost: test\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
        `${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`;
      expect((await rawHttp(url, req)).status).toBe(413);
    });

    it('enforces LiveGateway maxPayload, per-device socket cap, and per-IP upgrade rate limit', async () => {
      const limited = await createApp(baseConfig({ rateLimit: true, trustProxy: 'loopback' }));
      await limited.listen({ port: 0, host: '127.0.0.1' });
      const lUrl = (await limited.getUrl()).replace('[::1]', '127.0.0.1');
      const wsBase = lUrl.replace(/^http/, 'ws');
      try {
        const a = new TestClient(lUrl);
        await a.createFamily();

        // 1. Oversized WebSocket frame (> 4096 bytes) closes with 1009 (Message Too Big).
        const bigSocket = new WsClient(`${wsBase}/v1/live`, {
          headers: { authorization: `Bearer ${a.token}`, 'x-forwarded-for': '203.0.113.10' },
        });
        await new Promise<void>((resolve, reject) => {
          bigSocket.once('open', () => resolve());
          bigSocket.once('error', reject);
        });
        const bigClose = new Promise<number>((resolve) => bigSocket.once('close', (c) => resolve(c)));
        bigSocket.send('A'.repeat(5000));
        expect(await bigClose).toBe(1009);

        // 2. Opening 6 concurrent sockets for one device evicts the oldest so at most 4 stay open.
        const sockets: WsClient[] = [];
        let closedCount = 0;
        for (let i = 0; i < 6; i++) {
          const s = new WsClient(`${wsBase}/v1/live`, {
            headers: { authorization: `Bearer ${a.token}`, 'x-forwarded-for': '203.0.113.11' },
          });
          s.on('close', () => closedCount++);
          await new Promise<void>((resolve, reject) => {
            s.once('open', () => resolve());
            s.once('error', reject);
          });
          sockets.push(s);
          // Let server finish auth & eviction check before opening the next.
          await new Promise((r) => setTimeout(r, 40));
        }
        expect(closedCount).toBeGreaterThanOrEqual(2);
        for (const s of sockets) s.terminate();

        // 3. Bursting upgrades past LIVE_LIMIT from one IP returns close code 1013.
        const codes: number[] = [];
        for (let i = 0; i < LIVE_LIMIT.burst + 3; i++) {
          const s = new WsClient(`${wsBase}/v1/live`, { headers: { 'x-forwarded-for': '203.0.113.90' } });
          codes.push(await new Promise<number>((resolve) => s.once('close', (c) => resolve(c))));
        }
        expect(codes.filter((c) => c === 4401)).toHaveLength(LIVE_LIMIT.burst);
        expect(codes.filter((c) => c === 1013)).toHaveLength(3);
      } finally {
        await limited.close();
      }
    });

    it('never leaks tokens, ids, or stack details in responses or logs on malformed inputs', async () => {
      const a = await newFamily();
      const lines: string[] = [];
      const spies = [
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)),
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)),
        vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' '))),
        vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' '))),
      ];
      try {
        const probes = [
          fetch(`${url}/v1/blobs/not-a-uuid`, { headers: { authorization: `Bearer ${a.token}` } }),
          fetch(`${url}/v1/invites/not-a-uuid`, { headers: { authorization: `Bearer ${a.token}` } }),
          fetch(`${url}/v1/sync/pull?since=abc&limit=-5`, { headers: { authorization: `Bearer ${a.token}` } }),
          fetch(`${url}/v1/sync/push`, {
            method: 'POST',
            headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json' },
            body: '{"records":[{"id":"bad","kind":"log","epoch":"x"}]}',
          }),
          fetch(`${url}/v1/auth/challenge`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: `{"deviceId":"not-a-uuid","extra":${'['.repeat(20)}1${']'.repeat(20)}}`,
          }),
        ];
        const responses = await Promise.all(probes);
        for (const r of responses) {
          expect(r.status).toBeGreaterThanOrEqual(400);
          expect(r.status).toBeLessThan(500);
          const text = await r.text();
          expect(text).not.toContain(a.token);
          expect(text).not.toContain(a.familyId);
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      const logs = lines.join('\n');
      expect(logs).not.toContain(a.token);
      expect(logs).not.toContain(a.familyId);
      expect(logs).not.toContain(a.deviceId);
    });
  });

  describe('6. red-team findings (2026-12-29)', () => {
    /** A post-trial family without a purchase (limit 0) that once had a second device. */
    async function lapsedFamily() {
      const a = await newFamily();
      const past = newIdentity();
      await a.append({ type: 'add', deviceId: randomUUID(), keys: { sign: past.sign.publicKey, box: past.box.publicKey } });
      await a.removeDevice(a.log.at(-1)!.deviceId);
      const old = new Date(Date.now() - TRIAL_MS - 7 * 24 * 3600_000);
      await db`update families set created_at = ${old} where id = ${a.familyId}`;
      await db`update devices set added_at = ${old} where family_id = ${a.familyId}`;
      return a;
    }

    /** `n` signed adds continuing a's log, as a phone would give them back. */
    function adds(a: TestClient, n: number) {
      const log = [...a.log];
      for (let i = 0; i < n; i++) {
        const d = newIdentity();
        const change = { type: 'add' as const, deviceId: randomUUID(), keys: { sign: d.sign.publicKey, box: d.box.publicKey } };
        log.push(appendEntry(verifyDeviceLog(log), log.length, { id: a.deviceId, keys: a.identity }, change, Date.now()));
      }
      return log.slice(a.log.length);
    }

    const activeDevices = async (familyId: string) =>
      Number((await db`select count(*)::int as n from devices where family_id = ${familyId} and active`)[0]!.n);

    it("PROBE-01: the log restore is no way around the device limit", async () => {
      const a = await lapsedFamily();
      const [entry] = adds(a, 1);
      await expectStatus(a.request('POST', '/v1/families/me/log', { entry }), 409);
      // Never restored from a backup: nothing was lost, so nothing is taken back.
      await expectStatus(a.request('POST', '/v1/families/me/log/restore', { entries: adds(a, 12) }), 409);
      expect(await activeDevices(a.familyId)).toBe(1);
      // After a restore, entries come back past today's limit (they passed it when made), but never past the most
      // a family can have: 10 and the recovery key's one over.
      await db`update families set restore_gen = restore_gen + 1, restored_seq = seq, log_restorable = true where id = ${a.familyId}`;
      await expectStatus(a.request('POST', '/v1/families/me/log/restore', { entries: adds(a, 11) }), 409);
      expect(await activeDevices(a.familyId)).toBe(1);
      await a.request('POST', '/v1/families/me/log/restore', { entries: adds(a, 10) });
      expect(await activeDevices(a.familyId)).toBe(11);
    });

    it('PROBE-01: the restore window opens with a restore, stays open for each phone to give back its part, and closes with the next ordinary change', async () => {
      const { a } = await pairedFamily();
      const open = () => db`update families set restore_gen = restore_gen + 1, restored_seq = seq, log_restorable = true where id = ${a.familyId}`;
      const restorable = async () => (await db`select log_restorable from families where id = ${a.familyId}`)[0]!.log_restorable as boolean;
      await open();
      // Two phones, each with part of what the server lost.
      await a.request('POST', '/v1/families/me/log/restore', { entries: adds(a, 2) });
      await a.refresh();
      await a.request('POST', '/v1/families/me/log/restore', { entries: adds(a, 1) });
      await a.refresh();
      expect(await restorable()).toBe(true);
      // An ordinary append closes it: the log has moved on from what the server was restored with.
      const fresh = newIdentity();
      await a.append({ type: 'add', deviceId: randomUUID(), keys: { sign: fresh.sign.publicKey, box: fresh.box.publicKey } });
      expect(await restorable()).toBe(false);
      await expectStatus(a.request('POST', '/v1/families/me/log/restore', { entries: adds(a, 1) }), 409);
      // So does a rotation.
      await open();
      await a.rotate();
      expect(await restorable()).toBe(false);
      await expectStatus(a.request('POST', '/v1/families/me/log/restore', { entries: adds(a, 1) }), 409);
    });

    it('PROBE-04: no epoch without its keys through the log restore of a family never restored', async () => {
      const { a } = await pairedFamily();
      const epoch = appendEntry(a.state, a.log.length, { id: a.deviceId, keys: a.identity }, { type: 'epoch', deviceId: a.deviceId, familyKey: { epoch: 2, key: newSymmetricKey() } }, Date.now());
      await expectStatus(a.request('POST', '/v1/families/me/log/restore', { entries: [epoch] }), 409);
      expect((await db`select current_epoch from families where id = ${a.familyId}`)[0]!.current_epoch).toBe(1);
    });

    it('PROBE-02: a purchase moved by two families at once moves once', async () => {
      for (let round = 0; round < 6; round++) {
        const [a, b, c] = await Promise.all([newFamily(), newFamily(), newFamily()]);
        const token = apple.sign({ originalTransactionId: `race-${randomUUID()}`, bundleId: 'baby.subby.app', productId: PRODUCTS.family, environment: 'Production' });
        const body = { store: 'apple', product: PRODUCTS.family, token };
        await a.request('POST', '/v1/purchases', body);
        const results = await Promise.allSettled([b.request('POST', '/v1/purchases', { ...body, move: true }), c.request('POST', '/v1/purchases', { ...body, move: true })]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const refused = results.find((r) => r.status === 'rejected')!.reason as HttpError;
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ purchaseInUse: true, movableAt: expect.any(Number) });
        const winner = results[0]!.status === 'fulfilled' ? b : c;
        const [row] = await db`select family_id from purchases where id = ${`apple:${(JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { originalTransactionId: string }).originalTransactionId}`}`;
        expect(row!.family_id).toBe(winner.familyId);
        // The family it left gets its devices' grace.
        expect((await db`select limit_lowered_at from families where id = ${a.familyId}`)[0]!.limit_lowered_at).not.toBeNull();
      }
    });

    it("PROBE-03: a recovery session is refused before a photo's or a push's body, taking no slot", async () => {
      const { a, b } = await pairedFamily();
      const { client: rec } = await recoverySession(a);
      const { hostname, port } = new URL(url);
      const open: ReturnType<typeof connect>[] = [];
      // Sends only the head and keeps the connection open: the status must come without the body.
      const stalled = (method: string, path: string, length: number, type: string) =>
        new Promise<number>((resolve, reject) => {
          const socket = connect(Number(port), hostname);
          open.push(socket);
          const timer = setTimeout(() => reject(new Error(`${method} ${path} waited for its body`)), 3000);
          let data = '';
          socket.on('data', (chunk) => {
            data += chunk.toString('latin1');
            const m = /^HTTP\/1\.1 (\d{3})/.exec(data);
            if (m) (clearTimeout(timer), resolve(Number(m[1])));
          });
          socket.on('error', () => {});
          socket.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${rec.token}\r\nContent-Type: ${type}\r\nContent-Length: ${length}\r\n\r\n`);
        });
      try {
        for (let i = 0; i < 4; i++) expect(await stalled('PUT', `/v1/blobs/${randomUUID()}`, 1_000_000, 'application/octet-stream')).toBe(403);
        expect(await stalled('POST', '/v1/sync/push', 500_000, 'application/json')).toBe(403);
        expect(await stalled('POST', '/v1/keys/rotate', 500_000, 'application/json')).toBe(403);
        // The family's own phones still have all its slots.
        await Promise.all([a.uploadFile(new Uint8Array(1000).fill(1)), a.uploadFile(new Uint8Array(1000).fill(2)), b.uploadFile(new Uint8Array(1000).fill(3))]);
      } finally {
        for (const socket of open) socket.destroy();
      }
    });

    it('PROBE-06: live sockets are limited per IPv6 /48 too, and refused ones are cut quickly', async () => {
      const limited = await createApp(baseConfig({ rateLimit: true, trustProxy: 'loopback' }));
      await limited.listen({ port: 0, host: '127.0.0.1' });
      const lUrl = (await limited.getUrl()).replace('[::1]', '127.0.0.1');
      try {
        const codes: number[] = [];
        for (let i = 0; i < LIVE_LIMIT.burst * 4 + 3; i++) {
          const s = new WsClient(`${lUrl.replace(/^http/, 'ws')}/v1/live`, { headers: { 'x-forwarded-for': `2001:db8:cafe:${(i + 1).toString(16)}::1` } });
          codes.push(await new Promise<number>((resolve) => s.once('close', (c) => resolve(c))));
        }
        expect(codes.filter((c) => c === 4401)).toHaveLength(LIVE_LIMIT.burst * 4);
        expect(codes.filter((c) => c === 1013)).toHaveLength(3);

        // A client that never answers the close frame doesn't keep its socket (ws would wait 30 s).
        const { hostname, port } = new URL(lUrl);
        const started = Date.now();
        await new Promise<void>((resolve, reject) => {
          const socket = connect(Number(port), hostname);
          const timer = setTimeout(() => (socket.destroy(), reject(new Error('Still open'))), 6000);
          socket.on('data', () => {}); // read, never answer
          socket.on('close', () => (clearTimeout(timer), resolve()));
          socket.on('error', () => {});
          socket.write(
            `GET /v1/live HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`,
          );
        });
        expect(Date.now() - started).toBeLessThan(5000);
      } finally {
        await limited.close();
      }
    });
  });
});
