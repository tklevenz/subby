// The bridge's real sync code against the real server (needs the dev Postgres), with the server's `TestClient` as the
// parent's phone. The tests run in order, as one family's story.
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encodeInviteQr } from '@subby/shared/sync';
import type { LogBody } from '@subby/shared/sync/bodies';
import { startSyncServer } from '../../mobile/test/syncServer';
import { TestClient } from '../../server/test/client';
import { Commands } from '../src/commands';
import { pair } from '../src/pair';
import { Store } from '../src/store';
import { Sync } from '../src/sync';

const server = await startSyncServer();
afterAll(() => server?.stop());

describe.skipIf(!server)('as a device of the family', () => {
  const emma = uuidv7();
  const childBody = { name: 'Emma', birthDate: '2026-06-01', birthTime: null, dueDate: null, sex: null, photoBlob: null };
  const diaper = (): LogBody => ({ childId: emma, logType: 'diaper', startedAt: Date.now(), endedAt: null, createdBy: null, payload: { type: 'diaper', condition: 'wet' } });
  let phone: TestClient;
  let store: Store;
  let sync: Sync;

  beforeAll(async () => {
    phone = new TestClient(server!.url);
    await phone.createFamily();
    await phone.push([phone.seal('child', emma, childBody), phone.seal('log', uuidv7(), diaper())]);
    store = new Store(':memory:');
  });

  it('pairs with the code from the app', async () => {
    const { qr, secret } = await phone.invite();
    let shown = '';
    const paired = pair(store, `Join us: ${encodeInviteQr(qr)} bye`, (code) => (shown = code), 50);
    await vi.waitFor(() => expect(shown).toMatch(/\d/));
    const { code, approve } = await phone.reviewClaim(qr.i, secret);
    expect(shown).toBe(code);
    await approve();
    await paired;
    expect(store.family?.familyId).toBe(phone.familyId);
  });

  it("takes what's there, and names itself in the device list", async () => {
    sync = new Sync(store);
    await sync.now();
    expect(sync.status).toBe('ok');
    expect(store.children().map((c) => c.name)).toEqual(['Emma']);
    expect(store.logs(emma)).toHaveLength(1);
    const names = (await phone.pull()).filter((r) => r.record.kind === 'device').map((r) => r.body);
    expect(names).toEqual([{ name: 'Home Assistant' }]);
  });

  it("what it logs reaches the phone", async () => {
    new Commands(store).run(emma, 'sleep', 'ON');
    await sync.now();
    expect(store.pending()).toEqual([]);
    const [pulled] = await phone.pull();
    expect(pulled.body).toMatchObject({ childId: emma, logType: 'sleep', endedAt: null });
  });

  it('the newest edit wins', async () => {
    const sleep = store.logs(emma).find((l) => l.logType === 'sleep')!;
    // Ended here, then on the phone before this reached it.
    new Commands(store).run(emma, 'sleep', 'OFF');
    const body = { ...(store.get(sleep.id)!.body as LogBody), endedAt: sleep.startedAt + 5 };
    await phone.push([phone.seal('log', sleep.id, body, { updatedAt: Date.now() + 1000 })]);
    await sync.now();
    expect(store.get(sleep.id)).toMatchObject({ pending: false, deviceId: phone.deviceId, body: { endedAt: sleep.startedAt + 5 } });
  });

  it('follows a deletion and a new family key', async () => {
    const id = uuidv7();
    await phone.push([phone.seal('log', id, diaper())]);
    await sync.now();
    expect(store.get(id)?.deleted).toBe(false);
    await phone.refresh();
    await phone.rotate();
    await phone.push([phone.seal('log', id, null, { deleted: true, updatedAt: Date.now() + 10 })]);
    await sync.now();
    expect(store.get(id)).toMatchObject({ deleted: true, body: null });
    new Commands(store).run(emma, 'wet_diaper', 'PRESS');
    await sync.now();
    expect(store.pending()).toEqual([]);
    expect(store.family!.log.at(-1)!.epoch).toBe(2);
  });

  it('hears of changes live, also after a restart', async () => {
    sync = new Sync(store);
    sync.start();
    const id = uuidv7();
    await vi.waitFor(() => expect(sync.status).toBe('ok'));
    await new Promise((r) => setTimeout(r, 500));
    await phone.push([phone.seal('log', id, diaper())]);
    await vi.waitFor(() => expect(store.get(id)).toBeDefined(), 5000);
    sync.stop();
  });

  it('gives back what it wrote after the server lost data', async () => {
    // What a phone sees when the server is behind it.
    store.save([], { lastSeq: store.family!.lastSeq + 100 });
    await sync.now();
    expect(store.pending()).toEqual([]);
    expect(store.family).toMatchObject({ floors: [{ epoch: 2 }] });
    expect(sync.status).toBe('ok');
  });

  it('uploads what it logged while its clock was far ahead', async () => {
    new Commands(store).run(emma, 'wet_diaper', 'PRESS');
    const [row] = store.pending();
    store.save([{ ...row, updatedAt: Date.now() + 3 * 24 * 3_600_000 }]);
    await sync.now();
    expect(store.pending()).toEqual([]);
  });

  it('hears at once when a phone removes it', async () => {
    sync = new Sync(store);
    sync.start();
    await vi.waitFor(() => expect(sync.status).toBe('ok'));
    await new Promise((r) => setTimeout(r, 500));
    await phone.refresh();
    await phone.removeDevice(store.family!.deviceId);
    await vi.waitFor(() => expect(sync.status).toBe('removed'), 5000);
    sync.stop();
    expect(store.children()).toHaveLength(1);
  });
});
