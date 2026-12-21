import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import {
  assertLogContinues,
  belowFloors,
  entriesToRestore,
  entryHash,
  fromBase64,
  identityFromSeed,
  openFamilyKey,
  pulledEpochs,
  toBase64,
  verifyDeviceLog,
  withinEpoch,
  type DeviceLogState,
} from '@subby/shared/crypto';
import { LIVE_HEARTBEAT_MS, MAX_CLOCK_AHEAD_MS, compareVersions, openRecord, pageContinues, pushChunks, sealRecord, serverWentBack, settlePush, type LiveMessage, type PullResponse } from '@subby/shared/sync';
import { sameBody, validBody } from '@subby/shared/sync/bodies';
import { HttpError, Session } from './api';
import type { Family, Row, Store } from './store';

/**
 * `read_only`: over the family's device limit (hosted): it still reads, and what it logs waits for room.
 * `removed`: no longer one of the family's devices.
 */
export type Status = 'ok' | 'read_only' | 'unreachable' | 'removed' | 'error';

/** At most one full resync after a server restore per this long (as the app). */
const RESYNC_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 30_000;
/** Changes arrive over the live socket; this is for what it missed. */
const POLL_MS = 5 * 60_000;

type Pulled = PullResponse['records'][number];

/**
 * A device's side of the sync protocol, with the app's trust rules (docs/dev/sync.md): the server is believed only
 * where the signed device log and the family keys prove it. Unlike a phone it never changes the family: it signs
 * nothing into the device log, hands out no keys and starts no epochs (the phones do).
 */
export class Sync {
  status: Status = 'ok';
  private readonly session: Session;
  private readonly identity;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  private socket: WebSocket | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: Store,
    /** Data or the status may have changed. */
    private readonly onChange: () => void = () => {},
  ) {
    const f = this.family;
    this.identity = identityFromSeed(fromBase64(f.seed));
    this.session = new Session(f.server, f.deviceId, this.identity);
  }

  private get family(): Family {
    if (!this.store.family) throw new Error('Not paired');
    return this.store.family;
  }

  /** Keeps the store in sync until `stop`. */
  start() {
    this.request();
    void this.listen();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.socket?.terminate();
  }

  /** Syncs now (or right after the run going on), then every `POLL_MS`, sooner after a failure. */
  request() {
    clearTimeout(this.timer);
    void this.now()
      .catch((e: unknown) => console.error(`Sync failed (${this.status}): ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        if (this.stopped) return;
        clearTimeout(this.timer);
        const retry = this.status === 'unreachable' || this.status === 'error';
        this.timer = setTimeout(() => this.request(), retry ? RETRY_MS : POLL_MS);
      });
  }

  now(): Promise<void> {
    this.again = true;
    this.running ??= (async () => {
      try {
        while (this.again) {
          this.again = false;
          await this.run();
        }
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async run() {
    try {
      const state = await this.refresh();
      const pushed = await this.push(state);
      await this.pull(state);
      this.status = pushed ? 'ok' : 'read_only';
    } catch (e) {
      const status = e instanceof HttpError ? e.status : -1;
      if (status === 401 || (status === 404 && /unknown device/i.test((e as Error).message))) this.status = 'removed';
      else this.status = status === 0 || status === 429 || status >= 500 ? 'unreachable' : 'error';
      throw e;
    } finally {
      this.onChange();
    }
  }

  /** Verifies the device log (it must continue the one seen before) and takes family keys new to this device. */
  private async refresh(): Promise<DeviceLogState> {
    const seen = this.family.log;
    let { entries } = await this.session.log();
    const lost = entriesToRestore(entries, seen);
    if (lost) {
      await this.session.restoreLog(lost);
      ({ entries } = await this.session.log());
    }
    assertLogContinues(entries, { length: seen.length, head: entryHash(seen.at(-1)!) });
    const state = verifyDeviceLog(entries);
    if (!state.members.has(this.family.deviceId)) throw new HttpError(401, 'Removed from the family');

    const keys = { ...this.family.keys };
    for (const k of (await this.session.keys()).keys) keys[k.epoch] ??= toBase64(openFamilyKey(this.identity, state, k.epoch, fromBase64(k.sealed)));
    if (entries.length !== seen.length || Object.keys(keys).length !== Object.keys(this.family.keys).length) this.store.save([], { log: entries, keys });
    if (!keys[state.epoch]) throw new Error("This device doesn't have the current family key yet (a phone hands it over when it syncs)");
    return state;
  }

  /** Whether a record of `epoch` at `seq` can be genuine (see `genuineAt` in the app's engine). */
  private genuine(state: DeviceLogState, r: Pulled) {
    return withinEpoch(state, r.epoch, r.seq) && belowFloors(this.family.floors, r.epoch, r.seq) && r.epoch > this.family.pulledEpochs;
  }

  /** Decrypts and checks records; ones that don't open or are malformed are skipped, so they can't stop sync. */
  private open(records: Pulled[]): { record: Pulled; row: Row }[] {
    const keys = new Map(Object.entries(this.family.keys).map(([epoch, key]) => [Number(epoch), fromBase64(key)]));
    return records.flatMap((record) => {
      const { id, kind, updatedAt, deviceId, deleted } = record;
      let body: unknown;
      try {
        body = openRecord(keys, record);
      } catch (e) {
        // An epoch without a key fails the run: the next one fetches it.
        if (record.data !== null && !keys.has(record.epoch)) throw e;
        console.warn(`Skipped ${kind} record ${id}: it doesn't open`);
        return [];
      }
      const valid = deleted ? null : validBody<NonNullable<Row['body']>>(kind, body);
      if (!deleted && !valid) {
        console.warn(`Skipped malformed ${kind} record ${id}`);
        return [];
      }
      return [{ record, row: { id, kind, updatedAt, deviceId, deleted, pending: false, own: false, body: valid } }];
    });
  }

  /** Uploads what was logged here. False when the server takes nothing from this device (over the limit): it waits. */
  private async push(state: DeviceLogState): Promise<boolean> {
    // Logged while this clock was far ahead: dated now, or the server refuses the upload.
    const now = Date.now();
    const ahead = this.store.pending().filter((r) => r.updatedAt > now + MAX_CLOCK_AHEAD_MS);
    if (ahead.length) this.store.save(ahead.map((r) => ({ ...r, updatedAt: now })));
    const pending = this.store.pending();
    if (!pending.length) return true;
    const key = fromBase64(this.family.keys[state.epoch]);
    const records = pending.map(({ id, kind, updatedAt, deviceId, deleted, body }) => sealRecord(key, state.epoch, { id, kind, updatedAt, deviceId, deleted }, body));
    // The rows as they went up (one can be edited again while its push is under way).
    const sent = new Map(pending.map((r) => [r.id, r]));
    for (const chunk of pushChunks(records)) {
      let res;
      try {
        res = await this.session.push(chunk);
      } catch (e) {
        if (e instanceof HttpError && e.status === 402) return false;
        throw e;
      }
      // A stale entry is given up only for a version that really beats it: one that opens and can be genuine. Or for
      // its own copy under an older key, word for word (given back after a restore, but the server still had it; A24
      // in the app's engine): one every phone would take, of the same kind and at least the version pushed.
      const opened = this.open((res.newer ?? []).filter((r) => r.epoch in this.family.keys));
      const usable = new Set(
        opened
          .filter(({ record: r, row }) => {
            if (this.genuine(state, r) && (r.epoch === state.epoch || r.seq > this.family.lastSeq)) return true;
            const mine = sent.get(r.id);
            return (
              mine !== undefined &&
              mine.kind === r.kind &&
              mine.deleted === r.deleted &&
              compareVersions(r, mine) >= 0 &&
              withinEpoch(state, r.epoch, r.seq) &&
              belowFloors(this.family.floors, r.epoch, r.seq) &&
              (r.deleted || sameBody(r.kind, mine.body, row.body))
            );
          })
          .map((o) => o.record),
      );
      const { settled, newer } = settlePush(chunk, res, (r) => usable.has(r));
      const done = settled.flatMap((id) => {
        const row = this.store.get(id);
        // Edited again meanwhile: still pending.
        return row && row.updatedAt === sent.get(id)?.updatedAt ? [{ ...row, pending: false }] : [];
      });
      this.store.save([...done, ...this.store.newer(opened.filter((o) => newer.includes(o.record)).map((o) => o.row))]);
    }
    return true;
  }

  private async pull(state: DeviceLogState) {
    const before = pulledEpochs(state, this.family.lastSeq, this.family.pulledEpochs);
    if (before > this.family.pulledEpochs) this.store.save([], { pulledEpochs: before });
    for (;;) {
      const f = this.family;
      const since = f.lastSeq;
      const page = await this.session.pull(since);
      const gen = page.restored?.gen ?? 0;
      const restored = gen > f.restoreGen;
      if (since > 0 && (restored || serverWentBack(since, page))) {
        // The server lost data: read everything again, and give back what was written here. The phones do the rest.
        if (Date.now() - f.resyncedAt < RESYNC_COOLDOWN_MS) throw new Error('The server says it was restored again');
        const floor = { epoch: state.epoch, seq: restored ? Math.min(page.restored!.seq, page.seq) : page.seq };
        const written = this.store.writtenBy(f.deviceId).map((r) => ({ ...r, pending: true }));
        this.store.save(written, { lastSeq: 0, restoreGen: Math.max(gen, f.restoreGen), floors: [...f.floors, floor], resyncedAt: Date.now() });
        this.again = true;
        continue;
      }
      if (!pageContinues(since, page)) throw new Error(`The server's answer doesn't continue from ${since}`);
      const records = page.records.filter((r) => r.seq > since && r.seq <= page.seq && this.genuine(state, r));
      const rows = this.store.newer(this.open(records).map((o) => o.row));
      const progress = { lastSeq: page.seq, pulledEpochs: pulledEpochs(state, page.seq, f.pulledEpochs), restoreGen: Math.max(gen, f.restoreGen) };
      if (rows.length || page.seq !== since || restored) this.store.save(rows, progress);
      if (!page.more) return;
    }
  }

  /** The live socket: the server says when something changed, and this syncs. Reconnects for ever. */
  private async listen() {
    while (!this.stopped) {
      try {
        const { url, headers } = await this.session.live();
        await new Promise<void>((resolve) => {
          if (this.stopped) return resolve();
          const ws = (this.socket = new WebSocket(url, { headers }));
          // No heartbeat for a while: the connection is gone, whatever the socket says.
          let watchdog: NodeJS.Timeout;
          const alive = () => {
            clearTimeout(watchdog);
            watchdog = setTimeout(() => ws.terminate(), LIVE_HEARTBEAT_MS * 2.5);
          };
          alive();
          ws.on('open', () => this.request()); // whatever happened while it was closed
          ws.on('message', (data) => {
            alive();
            let type: LiveMessage['type'] | undefined;
            try {
              type = (JSON.parse(String(data)) as LiveMessage).type;
            } catch {
              // Not JSON (a proxy's): a change notice like any other.
            }
            if (type !== 'ping') this.request();
          });
          ws.on('error', () => {}); // 'close' follows
          ws.on('close', () => {
            clearTimeout(watchdog);
            resolve();
            if (!this.stopped) this.request(); // the server closes it when this device is removed
          });
        });
      } catch {
        // Unreachable, or removed: `request` reports it.
      }
      if (!this.stopped) await sleep(this.status === 'removed' ? POLL_MS : RETRY_MS, undefined, { ref: false });
    }
  }
}
