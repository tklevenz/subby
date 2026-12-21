import { uuidv7 } from 'uuidv7';
import {
  HOUR_MS,
  LogPayloadSchema,
  MINUTE_MS,
  TIMED_LOG_TYPES,
  endBeforeStart,
  isCompletePayload,
  isNapTime,
  isEmptySolids,
  overlappingSleep,
  pauseFeed,
  sameName,
  toggleSide,
  type LogEntry,
  type LogPayload,
} from '@subby/shared';
import type { LogBody } from '@subby/shared/sync/bodies';
import { ENTITIES, HIDDEN_FIELDS, runningTimer, type EntityKey } from './entities';
import type { Row, Store } from './store';

/** How long Undo reaches back. */
const UNDO_MS = HOUR_MS;
/** Well within what the server takes (`MAX_RECORD_DATA`): it would refuse the whole upload, every time. */
const MAX_LOG_CHARS = 50_000;

/** What Home Assistant may do: the switches and buttons of `ENTITIES`, and the log action. Each change syncs like a phone's. */
export class Commands {
  constructor(private readonly store: Store) {}

  /** A switch turned on or off, or a button pressed. */
  run(childId: string, key: string, payload: string, now = Date.now()) {
    if (!this.store.children().some((c) => c.id === childId)) throw new Error('No such child');
    const logs = this.store.logs(childId);
    // Anything else (an empty message, say) would count as "off" and end a timer.
    const payloads: Record<string, string[]> = { switch: ['ON', 'OFF'], button: ['PRESS'] };
    if (payloads[ENTITIES[key as EntityKey]?.platform]?.includes(payload) === false) throw new Error(`Unknown payload "${payload}"`);
    const on = payload === 'ON';
    switch (key as EntityKey) {
      case 'wet_diaper':
        return this.add(childId, { type: 'diaper', condition: 'wet' }, now, null);
      case 'dirty_diaper':
        return this.add(childId, { type: 'diaper', condition: 'dirty' }, now, null);
      case 'wet_and_dirty_diaper':
        return this.add(childId, { type: 'diaper', condition: 'both' }, now, null);
      case 'undo':
        return this.undo(childId, now);
      case 'sleep':
        return this.timer(childId, on, runningTimer.sleep(logs), { type: 'sleep', nap: isNapTime(now) }, now);
      case 'tummy_time':
        return this.timer(childId, on, runningTimer.tummy_time(logs), { type: 'activity', kind: 'tummy_time' }, now);
      case 'pumping':
        return this.timer(childId, on, runningTimer.pumping(logs), { type: 'pumping' }, now);
      case 'breastfeeding_left':
        return this.breastfeed(childId, on, 'left', runningTimer.breastfeeding(logs), now);
      case 'breastfeeding_right':
        return this.breastfeed(childId, on, 'right', runningTimer.breastfeeding(logs), now);
      default:
        throw new Error(`Unknown command ${key}`);
    }
  }

  private timer(childId: string, on: boolean, running: LogEntry | undefined, payload: LogPayload, now: number) {
    if (on && !running) this.add(childId, payload, now, null);
    if (!on && running) this.edit(running, { endedAt: Math.max(now, running.startedAt) });
  }

  /** On starts the feed, or switches a running one to this side; off ends the feed if this side is running. */
  private breastfeed(childId: string, on: boolean, side: 'left' | 'right', running: LogEntry | undefined, now: number) {
    if (running?.payload.type !== 'feed') {
      if (on) this.add(childId, toggleSide({ type: 'feed', method: 'breast' }, side, now), now, null);
      return;
    }
    const active = running.payload.timerSide === side;
    if (on && !active) this.edit(running, { payload: toggleSide(running.payload, side, now) });
    if (!on && active) this.edit(running, { payload: pauseFeed(running.payload, now), endedAt: Math.max(now, running.startedAt) });
  }

  /** Deletes what this bridge logged last for the child, if that was within the last hour. Never a phone's entry. */
  private undo(childId: string, now: number) {
    // A UUIDv7 starts with when it was made.
    const madeAt = (id: string) => parseInt(id.replaceAll('-', '').slice(0, 12), 16);
    const last = this.store
      .logs(childId)
      .filter((l) => this.store.get(l.id)!.own && now - madeAt(l.id) < UNDO_MS)
      .sort((a, b) => (a.id < b.id ? 1 : -1))[0];
    if (last) this.write({ ...this.store.get(last.id)!, deleted: true, body: null });
  }

  /**
   * Logs a complete entry from a JSON message: an entry's own fields (`type`, `method`, `amount_ml`…), `start` and `end`
   * (epoch ms or ISO, default now), and `child` (a name or id; not needed with one child). Empty fields count as
   * left out, so a script can send all of its own.
   */
  log(json: string, now = Date.now()) {
    if (json.length > MAX_LOG_CHARS) throw new Error('Too long');
    const { child, start, end, ...fields } = Object.fromEntries(
      Object.entries(JSON.parse(json) as Record<string, unknown>).filter(([, v]) => v !== null && v !== ''),
    );
    const childId = this.childId(child);

    const given = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()), v]));
    const payload = LogPayloadSchema.parse(given);
    // A misspelled field would silently log less than was meant ("amount": 120 → a bottle without an amount).
    const unknown = Object.keys(given).filter((k) => !Object.hasOwn(payload, k) || (k !== 'type' && HIDDEN_FIELDS.includes(k)));
    if (unknown.length) throw new Error(`Unknown fields for ${payload.type}: ${unknown.join(', ')}`);
    if (!isCompletePayload(payload) || isEmptySolids(payload)) throw new Error(`Incomplete ${payload.type}`);

    const startedAt = start === undefined ? now : toTime(start);
    const timed = TIMED_LOG_TYPES.includes(payload.type);
    if (payload.type === 'sleep' && start === undefined) throw new Error('A sleep needs a start');
    // A sleep or activity that began earlier lasted until now; a bottle is over at once.
    const lasts = payload.type === 'sleep' || payload.type === 'activity';
    const endedAt = !timed ? null : end !== undefined ? toTime(end) : lasts ? now : startedAt;
    if (Math.max(startedAt, endedAt ?? 0) > now + MINUTE_MS) throw new Error("That's in the future");
    if (endBeforeStart(startedAt, endedAt)) throw new Error('The end is before the start');

    if (payload.type === 'sleep') payload.nap ??= isNapTime(startedAt);
    this.add(childId, payload, startedAt, endedAt);
  }

  private childId(child: unknown): string {
    const children = this.store.children();
    if (child === undefined) {
      if (children.length === 1) return children[0].id;
      throw new Error(children.length ? 'Several children: say which one' : 'No children yet');
    }
    const found = children.filter((c) => c.id === child || `subby_${c.id}` === child || sameName(c.name, String(child)));
    if (found.length !== 1) throw new Error(`No (single) child "${String(child)}"`);
    return found[0].id;
  }

  private add(childId: string, payload: LogPayload, startedAt: number, endedAt: number | null) {
    if (payload.type === 'sleep' && overlappingSleep(this.store.logs(childId), startedAt, endedAt)) throw new Error('That overlaps another sleep');
    const body: LogBody = { childId, logType: payload.type, startedAt, endedAt, createdBy: null, payload };
    this.write({ id: uuidv7(), kind: 'log', updatedAt: 0, deviceId: '', deleted: false, pending: true, own: true, body });
  }

  private edit(entry: LogEntry, patch: Partial<LogBody>) {
    const row = this.store.get(entry.id)!;
    this.write({ ...row, body: { ...(row.body as LogBody), ...patch } });
  }

  /** Every change is a new version, by this device, for the next sync to push. */
  private write(row: Row) {
    // Past the version it replaces, also when the phone that wrote that one has a clock slightly ahead.
    this.store.save([{ ...row, updatedAt: Math.max(Date.now(), row.updatedAt + 1), deviceId: this.store.family!.deviceId, pending: true }]);
  }
}

function toTime(value: unknown): number {
  // Only a date or epoch ms: `new Date(true)` would be 1970.
  const ms = typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN;
  if (!Number.isFinite(ms)) throw new Error(`Not a time: ${String(value)}`);
  return ms;
}
