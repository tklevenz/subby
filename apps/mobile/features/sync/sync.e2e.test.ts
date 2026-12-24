import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fromBase64, newRecoveryWords, toBase64 } from '@subby/shared/crypto';
import { t } from '@subby/shared/i18n';
import { decodeInviteQr, encodeInviteQr, type InviteResponse, type PushResponse } from '@subby/shared/sync';
import type { LogEntry } from '@subby/shared';
import { startSyncServer, type SyncServer } from '../../test/syncServer';
// The server's simulated app: the other phone in the family.
import { TestClient } from '../../../server/test/client';

// The app's real sync code (engine, pairing, apply, records, photos, keystore, stores) on an in-memory database,
// against the real server on a throwaway Postgres database. Stubbed: what needs a phone (secure storage, photo
// files, notifications, store purchases).
vi.mock('../../db/client', async () => (await import('../../test/memoryDb')).memoryDb());
const secure = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItem: (k: string) => secure.get(k) ?? null,
  setItem: (k: string, v: string) => void secure.set(k, v),
  deleteItemAsync: async (k: string) => void secure.delete(k),
}));
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(randomBytes(n)) }));
vi.mock('expo/fetch', () => ({ fetch: globalThis.fetch }));
vi.mock('expo-device', () => ({ modelName: 'Pixel 10' }));
vi.mock('expo-application', () => ({ getAndroidId: () => '5f3a9c2e7b1d4a60' }));
vi.mock('expo-localization', () => ({ getLocales: () => [], getCalendars: () => [] }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('../../modules/subby-background-time', () => ({ backgroundTime: null }));
const files = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock('../photos', () => ({
  photoSize: (ref: string) => files.get(ref)?.length ?? null,
  readPhotoBytes: async (ref: string) => files.get(ref) ?? null,
  savePhotoBytes: (name: string, data: Uint8Array) => (files.set(name, data), name),
  deletePhoto: (ref: string | null | undefined) => void (ref && files.delete(ref)),
  deleteAllPhotos: () => files.clear(),
}));
const alerts = vi.hoisted(() => ({ notifyFamily: vi.fn(async () => {}), notifyRemoved: vi.fn(async () => {}) }));
vi.mock('../reminders/family', () => alerts);
vi.mock('../reminders/scheduler', () => ({ requestNotifications: async () => {} }));
vi.mock('./inactivity', () => ({ cancelInactivityWarning: async () => {}, planInactivityWarning: async () => {} }));
const access = vi.hoisted(() => ({ canWrite: true }));
vi.mock('./access', () => ({
  canWrite: () => access.canWrite,
  refreshEntitlement: async () => {},
  restoreQuietly: async () => 'none',
  forgetAccess: () => {},
  useAccessStore: { getState: () => ({ entitlement: null }) },
}));

const { db, schema } = await import('../../db/client');
const { useChildStore } = await import('../../store/useChildStore');
const { useLogStore } = await import('../../store/useLogStore');
const { useSettingsStore } = await import('../../store/useSettingsStore');
const engine = await import('./engine');
const family = await import('./family');
const { saveSync, sessionFor, useSyncStore } = await import('./state');

// The app's JSON requests: `beforePush` runs once, just before the app's next push goes out, and `answerPush`
// replaces the server's answer to it once (a hostile server).
let beforePush: (() => Promise<void>) | null = null;
let answerPush: ((real: PushResponse) => PushResponse) | null = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (beforePush && String(input).endsWith('/v1/sync/push')) {
    const run = beforePush;
    beforePush = null;
    await run();
  }
  if (answerPush && String(input).endsWith('/v1/sync/push')) {
    const answer = answerPush;
    answerPush = null;
    const res = await realFetch(input, init);
    return new Response(JSON.stringify(answer((await res.json()) as PushResponse)), { status: res.status, headers: res.headers });
  }
  return realFetch(input, init);
};

const server: SyncServer | null = await startSyncServer();
afterAll(async () => {
  await engine.turnOffSync().catch(() => {});
  await server?.stop();
});

const sync = () => useSettingsStore.getState().sync!;
const logRow = (id: string) => db.select().from(schema.logsTable).all().find((l) => l.id === id);
const childRow = (id: string) => db.select().from(schema.childrenTable).all().find((c) => c.id === id);
const pending = () => engine.pendingCount();
/** Lets the runs that pairing and setup asked for finish, then runs once more. */
const settle = async () => {
  await engine.syncSettled();
  await engine.syncNow();
};

/** Everything a TestClient pulled so far, newest version per id. */
function pulledBy(client: TestClient) {
  const seen = new Map<string, { record: { kind: string; deleted: boolean; deviceId: string; updatedAt: number }; body: unknown }>();
  return async () => {
    for (const r of await client.pull()) seen.set(r.record.id, r);
    return seen;
  };
}

describe.skipIf(!server)('sync with the real server', () => {
  const other = new TestClient(server?.url ?? '');
  const otherPulled = pulledBy(other);
  let childId = '';
  let bottle: LogEntry;

  beforeAll(async () => {
    const child = await useChildStore.getState().addChild({ name: 'Ada', birthDate: '2026-05-01' });
    childId = child.id;
    await useLogStore.getState().loadLogs(childId);
    bottle = await useLogStore.getState().addLog({ type: 'feed', method: 'bottle', amountMl: 120 });
    await useLogStore.getState().addLog({ type: 'diaper', condition: 'wet' });
  });

  it('sets up a family and uploads everything on the phone', async () => {
    await engine.setUpSync(server!.url, 'Kitchen phone');
    await settle();
    expect(useSyncStore.getState()).toMatchObject({ phase: 'idle', error: null, pending: 0 });
    expect(sync()).toMatchObject({ server: server!.url, names: { [sync().deviceId]: 'Kitchen phone' } });
    // The name carries this phone's install tag (Android), so a reinstall can be recognised.
    expect(sync().tags?.[sync().deviceId]).toMatch(/^[0-9a-f]{64}$/);
    expect(await pending()).toBe(0);
  });

  it('adds a phone: the codes match, and the new phone gets the family keys and everything in it', async () => {
    const invite = await family.createInvite();
    const qr = decodeInviteQr(invite.code);
    const theirCode = await other.claim(qr);
    const { claimant } = await family.inviteStatus(invite.inviteId);
    expect(family.claimCode(invite, claimant!)).toBe(theirCode);
    await family.approveClaim(claimant!);
    expect(await other.finishJoin(qr)).toBe(true);
    // A run that sees the new phone before `approveClaim` has saved it doesn't call it a stranger.
    await engine.syncSettled();
    await saveSync({ knownDevices: [sync().deviceId] });
    await engine.syncNow();
    expect(useSyncStore.getState().newDevices).toEqual([]);
    expect(sync().knownDevices).toContain(other.deviceId);

    const records = await otherPulled();
    expect(records.get(childId)?.body).toMatchObject({ name: 'Ada', birthDate: '2026-05-01', photoBlob: null });
    expect(records.get(bottle.id)?.body).toMatchObject({ childId, logType: 'feed', payload: { amountMl: 120 } });
    expect(records.get(sync().deviceId)?.body).toMatchObject({ name: 'Kitchen phone' });

    await settle();
    expect(useSyncStore.getState().members.map((m) => m.id).sort()).toEqual([sync().deviceId, other.deviceId].sort());
  });

  it("takes the other phone's new entries and edits, and tells the family alerts about them", async () => {
    const sleepId = '01a1aff5-0000-7000-8000-00000000a001';
    const now = Date.now();
    alerts.notifyFamily.mockClear();
    await other.push([
      other.seal('log', sleepId, { childId, logType: 'sleep', startedAt: now - 3600_000, endedAt: now, createdBy: null, payload: { type: 'sleep' } }),
      other.seal('child', childId, { name: 'Ada L.', birthDate: '2026-05-01', birthTime: '04:30', dueDate: null, sex: 'female', photoBlob: null }),
      other.seal('device', other.deviceId, { name: 'Grandma' }),
    ]);
    await engine.syncNow();

    expect(logRow(sleepId)).toMatchObject({ childId, logType: 'sleep', endedAt: now, syncStatus: 'synced' });
    expect(childRow(childId)).toMatchObject({ name: 'Ada L.', birthTime: '04:30', sex: 'female', syncStatus: 'synced' });
    // The stores were reloaded, so the screens show it.
    expect(useChildStore.getState().children[0]?.name).toBe('Ada L.');
    expect(useLogStore.getState().logs.some((l) => l.id === sleepId)).toBe(true);
    expect(sync().names?.[other.deviceId]).toBe('Grandma');
    const pulled = (alerts.notifyFamily.mock.calls as unknown as [{ after: LogEntry; deviceId: string }[]][]).flatMap(([logs]) => logs);
    expect(pulled.map((p) => [p.after.id, p.deviceId])).toEqual([[sleepId, other.deviceId]]);
  });

  it('settles a conflict by the newest edit, on both phones', async () => {
    // The other phone edited the bottle a moment after this one did, and pushed first.
    await useLogStore.getState().updateLog(bottle.id, { payload: { amountMl: 150 } });
    const theirs = Date.now() + 1000;
    await other.push([other.seal('log', bottle.id, { childId, logType: 'feed', startedAt: bottle.startedAt, endedAt: bottle.endedAt, createdBy: null, payload: { type: 'feed', method: 'bottle', amountMl: 90 } }, { updatedAt: theirs })]);
    await engine.syncNow();
    expect(logRow(bottle.id)).toMatchObject({ payload: { amountMl: 90 }, updatedAt: theirs, syncStatus: 'synced' });

    // Now this phone edits last: it wins on the other phone too.
    await new Promise((r) => setTimeout(r, 1100));
    await useLogStore.getState().updateLog(bottle.id, { payload: { amountMl: 100 } });
    await engine.syncNow();
    expect((await otherPulled()).get(bottle.id)?.body).toMatchObject({ payload: { amountMl: 100 } });
    expect(await pending()).toBe(0);
  });

  it('takes the newer version the server answers a push with, synced, when the other phone pushed in between', async () => {
    await useLogStore.getState().updateLog(bottle.id, { payload: { amountMl: 95 } });
    // Pulled already: the other phone's edit reaches the server after the pull, before this phone's push.
    const theirs = Date.now() + 1000;
    beforePush = async () => {
      await other.push([other.seal('log', bottle.id, { childId, logType: 'feed', startedAt: bottle.startedAt, endedAt: bottle.endedAt, createdBy: null, payload: { type: 'feed', method: 'bottle', amountMl: 85 } }, { updatedAt: theirs })]);
    };
    await engine.syncNow();
    expect(beforePush).toBeNull();
    expect(logRow(bottle.id)).toMatchObject({ payload: { amountMl: 85 }, updatedAt: theirs, syncStatus: 'synced' });
    expect(await pending()).toBe(0);
    await new Promise((r) => setTimeout(r, Math.max(0, theirs - Date.now() + 100))); // later edits here are newer
  });

  it('keeps an edit made while its push was on the way, and sends it too', async () => {
    await useLogStore.getState().updateLog(bottle.id, { payload: { amountMl: 105 } });
    // The bottle is read and sealed at 105; the edit to 110 lands before the server answers. Marking the row
    // synced on that answer would lose the 110: it stays pending, and the push goes on with it.
    let pushes = 0;
    beforePush = () => useLogStore.getState().updateLog(bottle.id, { payload: { amountMl: 110 } });
    const counting = globalThis.fetch;
    globalThis.fetch = (input, init) => (String(input).endsWith('/v1/sync/push') && pushes++, counting(input, init));
    try {
      await engine.syncNow();
    } finally {
      globalThis.fetch = counting;
    }
    expect(pushes).toBe(2);
    expect(logRow(bottle.id)).toMatchObject({ payload: { amountMl: 110 }, syncStatus: 'synced' });
    expect((await otherPulled()).get(bottle.id)?.body).toMatchObject({ payload: { amountMl: 110 } });
  });

  it('sends an entry logged during a run that already pushed when the screen locks right after', async () => {
    // The app opened and its run is past the push (pulling) when a sleep is logged and the screen locks.
    let leaving: Promise<void> | null = null;
    let logged: LogEntry | null = null;
    const plain = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (!leaving && String(input).includes('/v1/sync/pull')) {
        logged = await useLogStore.getState().addLog({ type: 'diaper', condition: 'dirty' });
        engine.requestSync(); // what the store subscription does
        leaving = engine.syncBeforeSuspend();
      }
      return plain(input, init);
    };
    try {
      await engine.syncNow();
      await leaving;
    } finally {
      globalThis.fetch = plain;
    }
    expect(logged).not.toBeNull();
    expect(await pending()).toBe(0);
    expect((await otherPulled()).has(logged!.id)).toBe(true);
  });

  it('a phone that may not push keeps pulling, and its newer edit wins over an older one pulled', async () => {
    access.canWrite = false;
    try {
      const mine = Date.now();
      await useLogStore.getState().updateLog(bottle.id, { payload: { amountMl: 115 } });
      // The other phone's edit is older than this one's, but newer than what the server has.
      await other.push([other.seal('log', bottle.id, { childId, logType: 'feed', startedAt: bottle.startedAt, endedAt: bottle.endedAt, createdBy: null, payload: { type: 'feed', method: 'bottle', amountMl: 80 } }, { updatedAt: mine - 1 })]);
      const theirNote = '01a1aff5-0000-7000-8000-00000000a002';
      await other.push([other.seal('log', theirNote, { childId, logType: 'note', startedAt: mine, endedAt: null, createdBy: null, payload: { type: 'note', text: 'Pulled while locked' } })]);
      await engine.syncNow();
      expect(logRow(theirNote)?.payload).toMatchObject({ text: 'Pulled while locked' });
      expect(logRow(bottle.id)).toMatchObject({ payload: { amountMl: 115 }, syncStatus: 'pending' });
    } finally {
      access.canWrite = true;
    }
    await engine.syncNow();
    expect((await otherPulled()).get(bottle.id)?.body).toMatchObject({ payload: { amountMl: 115 } });
  });

  it('sends a deletion as a sealed tombstone', async () => {
    const diaper = useLogStore.getState().logs.find((l) => l.logType === 'diaper')!;
    await useLogStore.getState().softDeleteLog(diaper.id);
    await engine.syncNow();
    expect((await otherPulled()).get(diaper.id)?.record).toMatchObject({ deleted: true, deviceId: sync().deviceId });
    // And the other way: their deletion scrubs the entry here.
    const sleepId = '01a1aff5-0000-7000-8000-00000000a001';
    await other.push([other.seal('log', sleepId, null, { deleted: true })]);
    await engine.syncNow();
    expect(logRow(sleepId)).toMatchObject({ isDeleted: true, payload: { type: 'sleep' }, syncStatus: 'synced' });
  });

  it('syncs photos as encrypted files, both ways', async () => {
    const jpeg = new Uint8Array(randomBytes(5000));
    files.set('first-smile.jpg', jpeg);
    const note = await useLogStore.getState().addLog({ type: 'note', text: 'First smile', photoUri: 'first-smile.jpg' });
    await engine.syncNow();
    const blob = logRow(note.id)!.payload.type === 'note' ? (logRow(note.id)!.payload as { photoBlob?: { id: string; key: string } }).photoBlob : undefined;
    expect(blob?.id).toBeDefined();
    const theirCopy = (await otherPulled()).get(note.id)?.body as { payload: { photoBlob: { id: string; key: string }; photoUri?: string } };
    // The file name stays on this phone; the reference to the encrypted file travels.
    expect(theirCopy.payload.photoUri).toBeUndefined();
    expect(await other.downloadFile(theirCopy.payload.photoBlob)).toEqual(jpeg);

    // A photo the other phone took of the child comes down and is saved here.
    const portrait = new Uint8Array(randomBytes(3000));
    const ref = await other.uploadFile(portrait);
    await other.push([other.seal('child', childId, { name: 'Ada L.', birthDate: '2026-05-01', birthTime: '04:30', dueDate: null, sex: 'female', photoBlob: ref }, { blobs: [ref.id] })]);
    await engine.syncNow();
    const photoUri = childRow(childId)?.photoUri;
    expect(photoUri).toBeTruthy();
    expect(files.get(photoUri!)).toEqual(portrait);
  });

  // The phone brought back with the recovery key (below), a member from then on.
  const rescued = new TestClient(server?.url ?? '');
  const epochNow = async () => (await engine.refreshKeys(sessionFor(sync()))).epoch;

  it('sets a recovery key that can bring the family back on a new phone', async () => {
    const words = newRecoveryWords();
    await family.setRecoveryKey(words);
    await settle();
    expect(useSyncStore.getState().hasRecovery).toBe(true);

    await rescued.recover(words);
    expect((await pulledBy(rescued)()).get(childId)?.body).toMatchObject({ name: 'Ada L.' });
    // This phone points out the phone it didn't add.
    await engine.syncNow();
    expect(useSyncStore.getState().newDevices).toContain(rescued.deviceId);
  });

  it('finishes what another phone left halfway: hands a new phone its keys, rotates after a removal', async () => {
    await settle(); // a run still going would see the new phone first, and so would `epochNow`
    const before = await epochNow();
    // The rescued phone adds a phone but stops before handing it the keys...
    const late = new TestClient(server!.url);
    const { qr, secret } = await rescued.invite();
    await late.claim(qr);
    await rescued.refresh();
    await rescued.append({ type: 'add', deviceId: late.deviceId, keys: { sign: late.identity.sign.publicKey, box: late.identity.box.publicKey } });
    // ...and removes the first phone without starting a new family key.
    await rescued.append({ type: 'remove', deviceId: other.deviceId });

    await engine.syncNow();
    expect(await epochNow()).toBe(before + 1);
    // Named once, though a run that heals something looks at the members twice.
    expect(useSyncStore.getState().newDevices.filter((id) => id === late.deviceId)).toHaveLength(1);
    // The new phone got every key from this one, the new epoch's too, and reads what this phone writes now.
    expect(await late.finishJoin(qr)).toBe(true);
    expect(late.currentEpoch).toBe(before + 1);
    const fresh = await useLogStore.getState().addLog({ type: 'diaper', condition: 'wet' });
    await engine.syncNow();
    expect((await pulledBy(late)()).get(fresh.id)?.record).toMatchObject({ deviceId: sync().deviceId });
    // The removed phone can't log in any more.
    await expect(other.login()).rejects.toMatchObject({ status: expect.any(Number) });
    // A rename this phone hasn't pulled yet arrives with the removal's rotation, and stays.
    await rescued.refresh();
    await rescued.push([rescued.seal('device', rescued.deviceId, { name: 'Renamed phone' })]);
    await family.removeDevice(late.deviceId);
    expect(sync().names?.[rescued.deviceId]).toBe('Renamed phone');
  });

  it('removes a phone with a new family key it never gets', async () => {
    const before = await epochNow();
    await family.removeDevice(rescued.deviceId);
    await settle();
    expect(await epochNow()).toBe(before + 1);
    expect(useSyncStore.getState().members.map((m) => m.id)).toEqual([sync().deviceId]);
    expect(sync().names?.[rescued.deviceId]).toBeUndefined();
    await expect(rescued.login()).rejects.toMatchObject({ status: expect.any(Number) });
  });

  it('settles what a server that went back still has under an older key, word for word (A24)', async () => {
    await settle();
    // Rows from before the last key: the server's copies are sealed with keys this phone pulled to their end.
    const before = await epochNow();
    expect(before).toBeGreaterThan(1);
    // The server lost what this phone pulled last: it syncs everything again, and pushes every row once more.
    await saveSync({ lastSeq: sync().lastSeq + 50 });
    await engine.syncNow();
    expect(sync().floors?.length).toBe(1);
    expect(await pending()).toBe(0);
    // An entry logged since still goes up, under the new key.
    await useLogStore.getState().addLog({ type: 'diaper', condition: 'dirty' });
    await engine.syncNow();
    expect(await pending()).toBe(0);
  });

  it("doesn't take an older copy under an older key for a newer edit that says the same", async () => {
    // An entry the server still has under an older key.
    const current = await epochNow();
    const { records } = await sessionFor(sync()).pull(0);
    const old = records.find((r) => r.kind === 'log' && !r.deleted && r.epoch < current && logRow(r.id));
    expect(old).toBeDefined();
    // Edited here back to what that copy says (an edit undone). A hostile server calls the push stale and shows
    // the older copy, which says the same: that's not this edit, so it stays pending.
    await useLogStore.getState().updateLog(old!.id, {});
    expect(logRow(old!.id)!.updatedAt).toBeGreaterThan(old!.updatedAt);
    answerPush = (real) => ({ seq: real.seq, accepted: [], stale: [old!.id], newer: [old!] });
    await engine.syncNow();
    expect(logRow(old!.id)?.syncStatus).toBe('pending');
    // An honest server's answer settles it.
    await engine.syncNow();
    expect(await pending()).toBe(0);
  });

  it('turns sync off: leaves the family and forgets its keys, keeping the data', async () => {
    await engine.turnOffSync();
    expect(useSettingsStore.getState().sync).toBeNull();
    expect(secure.size).toBe(0);
    expect(useSyncStore.getState().phase).toBe('off');
    expect(childRow(childId)?.name).toBe('Ada L.');
  });

  describe('joining a family with data on the phone', () => {
    const inviter = new TestClient(server?.url ?? '');
    const theirChild = '01a1aff5-0000-7000-8000-00000000b001';

    it('merges: takes what the family has and adds what only this phone has', async () => {
      await inviter.createFamily();
      await inviter.push([inviter.seal('child', theirChild, { name: 'Bo', birthDate: '2027-01-01', birthTime: null, dueDate: null, sex: null, photoBlob: null })]);
      const { qr, secret } = await inviter.invite();

      const join = await family.claimInvite(encodeInviteQr(qr));
      const { code, approve } = await inviter.reviewClaim(qr.i, secret);
      expect(join.code).toBe(code);
      expect(await family.joinStatus(join)).toBe('claimed');
      await approve();
      expect(await family.joinStatus(join)).toBe('approved');
      expect(await family.hasLocalData()).toBe(true);
      await family.finishJoin(join, 'merge', 'Pixel 10');
      await settle();

      expect(sync().merging).toBeUndefined();
      expect(childRow(theirChild)).toMatchObject({ name: 'Bo', syncStatus: 'synced' });
      await inviter.refresh();
      const theirs = await pulledBy(inviter)();
      expect(theirs.get(childId)?.body).toMatchObject({ name: 'Ada L.' });
      expect(theirs.get(bottle.id)?.body).toMatchObject({ payload: { amountMl: 115 } });
      expect(await pending()).toBe(0);
    });

    it('is told once when another phone removed it', async () => {
      await inviter.refresh();
      await inviter.removeDevice(sync().deviceId);
      alerts.notifyRemoved.mockClear();
      await expect(engine.syncNow()).rejects.toBeTruthy();
      expect(useSyncStore.getState()).toMatchObject({ phase: 'error', removed: true });
      await expect(engine.syncNow()).rejects.toBeTruthy();
      expect(alerts.notifyRemoved).toHaveBeenCalledTimes(1);
      // Logging still works; the entry just stays on this phone.
      await useLogStore.getState().addLog({ type: 'diaper', condition: 'dirty' });
      expect(await pending()).toBeGreaterThan(0);
    });
  });

  describe('recovering with the recovery words, and joining going wrong', () => {
    const lost = new TestClient(server?.url ?? '');
    const words = newRecoveryWords();
    const cleo = '01a1aff5-0000-7000-8000-00000000c001';
    const logLength = async () => (await sessionFor(sync()).log()).entries.length;

    it("needs sync set up to invite, and recovery words some family has", async () => {
      await engine.turnOffSync();
      await expect(family.createInvite()).rejects.toThrow(t('sync.error.notSetUp'));
      await expect(family.recoverFamily(server!.url, newRecoveryWords(), 'merge', 'Pixel 10')).rejects.toThrow(t('sync.error.recoveryNoFamily'));
    });

    it('recovers a family with the words alone, replacing what was on this phone', async () => {
      await lost.createFamily();
      await lost.push([lost.seal('child', cleo, { name: 'Cleo', birthDate: '2025-03-01', birthTime: null, dueDate: null, sex: null, photoBlob: null })]);
      await lost.setRecovery(words);
      files.set('left-behind.jpg', new Uint8Array(10));

      await family.recoverFamily(server!.url, words, 'replace', 'Pixel 10');
      await settle();
      expect(sync().familyId).toBe(lost.familyId);
      expect(db.select().from(schema.childrenTable).all().map((c) => c.id)).toEqual([cleo]);
      expect(useChildStore.getState().children.map((c) => c.name)).toEqual(['Cleo']);
      expect(files.size).toBe(0);
      expect(useSyncStore.getState().members.map((m) => m.id).sort()).toEqual([lost.deviceId, sync().deviceId].sort());
    });

    it('removes the lost phones in one go, skipping itself and phones not in the family', async () => {
      const before = await logLength();
      await family.removeDevices([]);
      await family.removeDevices(['01a1aff5-0000-7000-8000-0000000dead0']);
      expect(await logLength()).toBe(before);
      await family.removeDevices([lost.deviceId, sync().deviceId, '01a1aff5-0000-7000-8000-0000000dead0']);
      await settle();
      // One `remove` and one new epoch.
      expect(await logLength()).toBe(before + 2);
      expect(useSyncStore.getState().members.map((m) => m.id)).toEqual([sync().deviceId]);
    });

    it('sets the same words again without logging them twice; new words owe a new key', async () => {
      const before = await logLength();
      await family.setRecoveryKey(words);
      expect(await logLength()).toBe(before);
      const epoch = (await engine.refreshKeys(sessionFor(sync()))).epoch;
      await family.setRecoveryKey(newRecoveryWords());
      await settle();
      // The old words must not read on: the run after starts a new epoch.
      expect((await engine.refreshKeys(sessionFor(sync()))).epoch).toBe(epoch + 1);
    });

    it('refuses a claim altered on the way', async () => {
      const invite = await family.createInvite();
      await new TestClient(server!.url).claim(decodeInviteQr(invite.code));
      const { claimant } = await family.inviteStatus(invite.inviteId);
      const altered = { ...claimant!, boxKey: toBase64(randomBytes(32)) };
      expect(() => family.claimCode(invite, altered)).toThrow(t('sync.error.claimAltered'));
    });

    it('says what went wrong with a code: unknown, already used, or the connection', async () => {
      await engine.turnOffSync();
      const host = new TestClient(server!.url);
      await host.createFamily();
      const { qr } = await host.invite();
      await expect(family.claimInvite(encodeInviteQr({ ...qr, i: randomUUID() }))).rejects.toThrow(t('sync.error.codeInvalid'));
      await new TestClient(server!.url).claim(qr);
      await expect(family.claimInvite(encodeInviteQr(qr))).rejects.toThrow(t('sync.error.codeUsed'));
      const unknown = { qr: { ...qr, i: randomUUID() }, deviceId: randomUUID(), code: '' };
      await expect(family.joinStatus(unknown)).rejects.toThrow(t('sync.error.connectionLost'));
    });

    it("refuses a family whose phone list doesn't have the phone from the QR code", async () => {
      const host = new TestClient(server!.url);
      await host.createFamily();
      const { qr, secret } = await host.invite();
      // A QR code naming another inviting phone than the one that's in the family.
      const join = await family.claimInvite(encodeInviteQr({ ...qr, p: toBase64(randomBytes(32)) }));
      await (await host.reviewClaim(qr.i, secret)).approve();
      await expect(family.finishJoin(join, 'merge', 'Pixel 10')).rejects.toThrow(t('sync.error.logMismatch'));
      expect(useSettingsStore.getState().sync).toBeNull();
    });

    it('waits for the inviting phone to hand over the keys', async () => {
      const host = new TestClient(server!.url);
      await host.createFamily();
      const { qr } = await host.invite();
      const join = await family.claimInvite(encodeInviteQr(qr));
      const { claimant } = await host.request<InviteResponse>('GET', `/v1/invites/${qr.i}`);
      // Added to the phone list, but the grant comes late (the inviting phone's app was closed in between).
      await host.append({ type: 'add', deviceId: claimant!.deviceId, keys: { sign: fromBase64(claimant!.signKey), box: fromBase64(claimant!.boxKey) } });
      const joined = family.finishJoin(join, 'merge', 'Pixel 10');
      await new Promise((r) => setTimeout(r, 300));
      await host.grantAll(claimant!.deviceId, fromBase64(claimant!.boxKey));
      await joined;
      await settle();
      expect(sync().familyId).toBe(host.familyId);
    }, 15_000);
  });
});

// Hosted (as sync.subby.baby): what only device limits bring.
const hosted: SyncServer | null = server ? await startSyncServer({ hosted: true }) : null;
afterAll(async () => {
  await hosted?.stop();
});

describe.skipIf(!hosted)('recovering into a full family (hosted)', () => {
  it('recovers one over the limit, and sends its name once a lost device is gone', async () => {
    await engine.turnOffSync();
    // Ten devices, the trial's limit.
    const lost = new TestClient(hosted!.url);
    await lost.createFamily();
    for (let i = 0; i < 9; i++) {
      const { qr, secret } = await lost.invite();
      const phone = new TestClient(hosted!.url);
      await phone.claim(qr);
      await (await lost.reviewClaim(qr.i, secret)).approve();
      await phone.finishJoin(qr);
    }
    const words = newRecoveryWords();
    await lost.setRecovery(words);

    // One over: it only reads, so the server refused its name (402), and that mustn't fail the recovery
    // (it did on the Pixel 7, 2026-12-02, and hid the step for removing the lost devices).
    access.canWrite = false;
    await family.recoverFamily(hosted!.url, words, 'replace', 'Pixel 10');
    await settle();
    expect(sync().familyId).toBe(lost.familyId);
    expect(useSyncStore.getState().members).toHaveLength(11);
    expect(sync().names?.[sync().deviceId]).toBeUndefined();

    await family.removeDevices([lost.deviceId]);
    access.canWrite = true;
    await settle();
    expect(sync().names?.[sync().deviceId]).toBe('Pixel 10');
  }, 30_000);
});
