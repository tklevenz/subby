import { setTimeout as sleep } from 'node:timers/promises';
import { uuidv7 } from 'uuidv7';
import { fromBase64, identityFromSeed, openFamilyKey, pairingCode, randomBytes, toBase64, verifyDeviceLog } from '@subby/shared/crypto';
import { claimKeyOf, claimMac, decodeInviteQr, type InviteResponse } from '@subby/shared/sync';
import { call, Session } from './api';
import type { Store } from './store';

/** How this device is called in the app's device list (it can be renamed there). */
const DEVICE_NAME = 'Home Assistant';

/**
 * Joins the family with an invite from the app (Sync → Add a device), like a phone that scanned its QR code.
 * `showCode` gets the 6 digits to compare with the app's before approving there.
 */
export async function pair(store: Store, invite: string, showCode: (code: string) => void, pollMs = 2000) {
  const qr = decodeInviteQr(invite);
  const info = await call<{ service?: string; protocol?: number }>(qr.s, 'GET', '/v1/info');
  if (info.service !== 'subby-sync' || info.protocol !== 1) throw new Error(`${qr.s} isn't a Subby Sync server this bridge can talk to`);

  const seed = randomBytes(32);
  const identity = identityFromSeed(seed);
  const deviceId = uuidv7();
  const secret = fromBase64(qr.k);
  const claimKey = toBase64(claimKeyOf(secret));
  const sign = identity.sign.publicKey;
  const box = identity.box.publicKey;
  await call(qr.s, 'POST', `/v1/invites/${qr.i}/claim`, {
    claimKey,
    deviceId,
    signKey: toBase64(sign),
    boxKey: toBase64(box),
    mac: claimMac(secret, deviceId, sign, box),
  });
  showCode(pairingCode(fromBase64(qr.p), sign, secret));

  // Invites expire after 10 minutes; a server that never says so doesn't keep the pairing page waiting.
  const until = Date.now() + 15 * 60_000;
  for (;;) {
    const { status } = await call<InviteResponse>(qr.s, 'POST', `/v1/invites/${qr.i}/status`, { claimKey });
    if (status === 'approved') break;
    if (status === 'expired' || Date.now() > until) throw new Error('The invite expired before it was approved');
    await sleep(pollMs);
  }

  const session = new Session(qr.s, deviceId, identity);
  const { familyId } = await session.login();
  const { entries } = await session.log();
  const state = verifyDeviceLog(entries);
  // The device whose code was pasted must be in the family: the server alone can't vouch for it.
  const inviter = state.members.get(qr.d);
  if (!inviter || toBase64(inviter.signKey) !== qr.p || !state.members.has(deviceId)) throw new Error("The family's device list doesn't match the invite");

  // The app hands over the keys right after adding the device; if that failed, its next sync does.
  const keys: Record<number, string> = {};
  for (let attempt = 0; !keys[state.epoch]; attempt++) {
    if (attempt === 10) throw new Error("The app didn't hand over the family key. Open Subby there and pair again");
    if (attempt) await sleep(pollMs);
    for (const k of (await session.keys()).keys) keys[k.epoch] ??= toBase64(openFamilyKey(identity, state, k.epoch, fromBase64(k.sealed)));
  }

  store.save([{ id: deviceId, kind: 'device', updatedAt: Date.now(), deviceId, deleted: false, pending: true, own: true, body: { name: DEVICE_NAME } }], {
    server: qr.s,
    familyId,
    deviceId,
    seed: toBase64(seed),
    keys,
    log: entries,
    lastSeq: 0,
    pulledEpochs: 0,
    restoreGen: 0,
    floors: [],
    resyncedAt: 0,
  });
}
