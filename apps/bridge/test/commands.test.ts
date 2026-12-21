import { beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from 'uuidv7';
import { setLocale, t } from '@subby/shared/i18n';
import type { LogPayload } from '@subby/shared';
import { Commands } from '../src/commands';
import { ENTITIES, childDiscovery, childState } from '../src/entities';
import { Store, type Family } from '../src/store';

const me = uuidv7();
const phone = uuidv7();
const emma = uuidv7();
const family: Family = { server: '', familyId: '', deviceId: me, seed: '', keys: {}, log: [], lastSeq: 0, pulledEpochs: 0, restoreGen: 0, floors: [], resyncedAt: 0 };

let store: Store;
let commands: Commands;

const child = (id: string, name: string) => ({
  id, kind: 'child' as const, updatedAt: 1, deviceId: phone, deleted: false, pending: false, own: false,
  body: { name, birthDate: '2026-06-01', birthTime: null, dueDate: null, sex: null, photoBlob: null },
});
/** An entry a phone logged. */
const entry = (payload: LogPayload, startedAt: number, endedAt: number | null) => {
  const row = {
    id: uuidv7(), kind: 'log' as const, updatedAt: startedAt, deviceId: phone, deleted: false, pending: false, own: false,
    body: { childId: emma, logType: payload.type, startedAt, endedAt, createdBy: null, payload },
  };
  store.save([row]);
  return row.id;
};
const logs = () => store.logs(emma);
const state = (key: string, now = Date.now()) => (childState(store.children()[0], logs(), now) as Record<string, { state: unknown; attributes: Record<string, unknown> }>)[key];
const log = (fields: object) => commands.log(JSON.stringify(fields));

beforeEach(() => {
  store = new Store(':memory:');
  store.save([child(emma, 'Emma')], family);
  commands = new Commands(store);
});

describe('switches and buttons', () => {
  it('logs a diaper, to be synced', () => {
    commands.run(emma, 'wet_and_dirty_diaper', 'PRESS');
    expect(logs()[0]).toMatchObject({ logType: 'diaper', endedAt: null, payload: { condition: 'both' }, syncStatus: 'pending' });
    expect(state('diapers_today').state).toBe(1);
  });

  it('starts and ends a sleep, and ignores doing either twice', () => {
    commands.run(emma, 'sleep', 'ON');
    commands.run(emma, 'sleep', 'ON');
    expect(logs()).toHaveLength(1);
    expect(state('sleep').state).toBe('ON');
    expect(state('awake_since').state).toBeNull();
    commands.run(emma, 'sleep', 'OFF');
    commands.run(emma, 'sleep', 'OFF');
    expect(logs()[0].endedAt).not.toBeNull();
    expect(state('sleep').state).toBe('OFF');
  });

  it("ends a phone's sleep, with a newer version than the phone's", () => {
    const ahead = Date.now() + 60_000;
    const id = entry({ type: 'sleep' }, Date.now() - 1000, null);
    store.save([{ ...store.get(id)!, updatedAt: ahead }]);
    commands.run(emma, 'sleep', 'OFF');
    expect(store.get(id)).toMatchObject({ updatedAt: ahead + 1, deviceId: me, pending: true });
  });

  it('breastfeeds: switching sides keeps one feed, turning the running side off ends it', () => {
    const t0 = Date.now() - 600_000;
    commands.run(emma, 'breastfeeding_left', 'ON', t0);
    commands.run(emma, 'breastfeeding_right', 'ON', t0 + 300_000);
    expect([state('breastfeeding_left').state, state('breastfeeding_right').state]).toEqual(['OFF', 'ON']);
    commands.run(emma, 'breastfeeding_left', 'OFF', t0 + 300_000); // not the running side
    commands.run(emma, 'breastfeeding_right', 'OFF', t0 + 420_000);
    expect(logs()).toHaveLength(1);
    expect(logs()[0]).toMatchObject({ endedAt: t0 + 420_000, payload: { leftSeconds: 300, rightSeconds: 120, lastSide: 'right' } });
    expect(state('next_side').state).toBe('left');
  });

  it('a feed never ends before it starts, when the phone that started it has a fast clock', () => {
    const now = Date.now();
    entry({ type: 'feed', method: 'breast', timerSide: 'left', timerSideSince: now + 5000 } as LogPayload, now + 5000, null);
    commands.run(emma, 'breastfeeding_left', 'OFF', now);
    expect(logs()[0].endedAt).toBe(now + 5000);
  });

  it("undoes only what it logged itself, newest first", () => {
    const id = entry({ type: 'sleep' }, Date.now() - 1000, null);
    commands.run(emma, 'wet_diaper', 'PRESS');
    commands.run(emma, 'sleep', 'OFF'); // a phone's entry, edited here
    commands.run(emma, 'undo', 'PRESS');
    commands.run(emma, 'undo', 'PRESS');
    expect(logs().map((l) => l.id)).toEqual([id]);
  });

  it('refuses unknown children and commands', () => {
    expect(() => commands.run(uuidv7(), 'sleep', 'ON')).toThrow('No such child');
    expect(() => commands.run(emma, 'birthday', 'ON')).toThrow('Unknown command');
    expect(() => commands.run(emma, 'sleep', '')).toThrow('Unknown payload');
  });
});

describe('the log action', () => {
  it("takes an entry's fields, leaving out empty ones", () => {
    log({ child: 'emma', type: 'feed', method: 'bottle', milk_type: 'formula', amount_ml: 120, notes: '', start: null });
    expect(logs()[0].payload).toEqual({ type: 'feed', method: 'bottle', milkType: 'formula', amountMl: 120 });
    expect(logs()[0].endedAt).toBe(logs()[0].startedAt);
    expect(state('bottle_today').state).toBe(120);
    expect(state('last_feeding').attributes).toMatchObject({ method: 'bottle', amount_ml: 120 });
  });

  it('takes times, and a sleep that lasted until now', () => {
    const start = Date.now() - 3_600_000;
    log({ type: 'sleep', start });
    expect(state('last_sleep').state).toBe(60);
    log({ type: 'diaper', condition: 'wet', start: '2026-12-01T10:00:00+01:00' });
    expect(logs().at(-1)!.startedAt).toBe(Date.parse('2026-12-01T09:00:00Z'));
  });

  it('refuses what would be logged wrong', () => {
    const now = Date.now();
    expect(() => log({ type: 'feed', method: 'bottle', amount: 120 })).toThrow('Unknown fields for feed: amount');
    expect(() => log({ type: 'note', text: 'x', photo_uri: 'a.jpg' })).toThrow('Unknown fields');
    expect(() => log({ type: 'note', text: 'x', to_string: 'x' })).toThrow('Unknown fields for note: toString');
    expect(() => log({ type: 'diaper', condition: 'wet', start: true })).toThrow('Not a time');
    expect(() => log({ type: 'diaper', condition: 'wet', start: [2026] })).toThrow('Not a time');
    expect(() => log({ type: 'diaper', condition: 'sparkly' })).toThrow();
    expect(() => log({ type: 'growth' })).toThrow('Incomplete');
    expect(() => log({ type: 'feed', method: 'solids' })).toThrow('Incomplete');
    expect(() => log({ type: 'temperature', celsius: 98.6 })).toThrow('Incomplete');
    expect(() => log({ type: 'sleep', start: now + 3_600_000 })).toThrow('future');
    expect(() => log({ type: 'sleep', start: now, end: now - 1000 })).toThrow('before the start');
    entry({ type: 'sleep' }, now - 1000, null);
    expect(() => log({ type: 'sleep', start: now - 5000 })).toThrow('overlaps');
    expect(logs()).toHaveLength(1);
  });

  it('refuses what the server would not take', () => {
    expect(() => log({ type: 'note', text: 'x'.repeat(60_000) })).toThrow('Too long');
  });

  it('needs to know which child when there are several', () => {
    const max = uuidv7();
    store.save([child(max, 'Max')]);
    expect(() => log({ type: 'diaper', condition: 'wet' })).toThrow('which one');
    store.save([child(uuidv7(), 'Undefined')]);
    expect(() => log({ type: 'diaper', condition: 'wet' })).toThrow('which one');
    expect(() => log({ child: 'Lea', type: 'diaper', condition: 'wet' })).toThrow('Lea');
    log({ child: `subby_${max}`, type: 'diaper', condition: 'wet' });
    expect(store.logs(max)).toHaveLength(1);
  });
});

describe('what Home Assistant is told', () => {
  it('has a state for everything before anything is logged', () => {
    const states = childState(store.children()[0], [], Date.now());
    expect(states.last_feeding).toEqual({ state: null, attributes: {} });
    expect(states.weight).toEqual({ state: null, attributes: {} });
  });

  it('finds each measurement in the latest entry that has it', () => {
    entry({ type: 'growth', heightCm: 60 }, 1000, null);
    entry({ type: 'growth', weightG: 5432 }, 2000, null);
    expect([state('height').state, state('weight').state]).toEqual([60, 5.432]);
  });

  it('names the next dose of what is still taken', () => {
    const now = Date.now();
    const dose = (name: string, hoursAgo: number) => entry({ type: 'medication', name, nextDoseIntervalMin: 360 } as LogPayload, now - hoursAgo * 3_600_000, null);
    dose('Antibiotic', 240);
    dose('Paracetamol', 1);
    expect(state('next_medication')).toMatchObject({ state: new Date(now + 5 * 3_600_000).toISOString(), attributes: { name: 'Paracetamol' } });
  });

  it('never publishes a photo key', () => {
    entry({ type: 'note', text: 'hi', photoUri: 'a.jpg', photoBlob: { id: uuidv7(), key: 'secret' } }, 1000, null);
    expect(Object.keys(state('last_note').attributes)).toEqual(['start', 'text']);
  });

  it('names entities in the language, and keeps their ids', () => {
    setLocale('en');
    const { components } = childDiscovery({ ...store.children()[0], name: 'Zoë Marie' });
    expect(components.last_diaper).toMatchObject({ name: 'Last diaper', default_entity_id: 'sensor.zoe_marie_last_diaper' });
    for (const e of Object.values(ENTITIES)) expect(t(e.name)).not.toBe(e.name);
  });
});
