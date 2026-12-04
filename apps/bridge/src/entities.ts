import {
  HOUR_MS,
  MINUTE_MS,
  activeSleep,
  activeTimers,
  dailyStats,
  lastOfType,
  lastWakeAt,
  medicationsDue,
  predictNextSleep,
  startOfDay,
  suggestedNextSide,
  type Child,
  type DayStats,
  type LogEntry,
} from '@subby/shared';
import { t, type MessageKey } from '@subby/shared/i18n';

/** What a child's states are worked out from. `logs`: newest first. */
type Context = { child: Child; logs: LogEntry[]; now: number; today: DayStats };
type Value = string | number | null;

type Entity = {
  platform: 'sensor' | 'switch' | 'button';
  name: MessageKey;
  icon?: string;
  /** Home Assistant's own options for the entity (device class, unit…). */
  config?: Record<string, unknown>;
  /** Buttons have no state. */
  state?: (c: Context) => Value;
  /** The entry behind the state: its fields become the entity's attributes. */
  entry?: (c: Context) => LogEntry | undefined;
};

const time = (ms: number | null | undefined): Value => (ms == null ? null : new Date(ms).toISOString());
const minutes = (ms: number) => Math.round(ms / MINUTE_MS);
const round = (n: number | undefined): Value => (n === undefined ? null : Math.round(n * 100) / 100);
const onOff = (on: boolean): Value => (on ? 'ON' : 'OFF');

const TIMESTAMP = { device_class: 'timestamp' };
const measurement = (unit: string, deviceClass?: string) => ({ unit_of_measurement: unit, state_class: 'measurement', ...(deviceClass ? { device_class: deviceClass } : {}) });
const MINUTES = measurement('min', 'duration');
// Not `volume`: Home Assistant takes that one for meters only.
const MILLILITERS = measurement('mL', 'volume_storage');
const COUNT = { state_class: 'measurement' };

/** The last finished sleep, pumping or tummy time (`lastOfType` would give a running one). */
const lastFinished = (logs: LogEntry[], match: (l: LogEntry) => boolean) => logs.find((l) => l.endedAt !== null && match(l));
const isTummyTime = (l: LogEntry) => l.payload.type === 'activity' && l.payload.kind === 'tummy_time';
/** Not one long past, as on the app's home screen: a medicine that has stopped shouldn't hide the next one. */
const nextDose = (logs: LogEntry[], now: number) => medicationsDue(logs).find((d) => now - d.dueAt < 12 * HOUR_MS);
/** The latest entry that measured this one (an entry may hold a weight but no height). */
const lastGrowth = (logs: LogEntry[], field: 'weightG' | 'heightCm' | 'headCm') => {
  const entry = logs.find((l) => l.payload.type === 'growth' && l.payload[field] !== undefined);
  return { entry, value: entry?.payload.type === 'growth' ? entry.payload[field] : undefined };
};
const length = (l: LogEntry | undefined): Value => (l ? minutes(l.endedAt! - l.startedAt) : null);

export const runningTimer = {
  sleep: (logs: LogEntry[]) => activeSleep(logs),
  tummy_time: (logs: LogEntry[]) => activeTimers(logs).find(isTummyTime),
  pumping: (logs: LogEntry[]) => activeTimers(logs).find((l) => l.logType === 'pumping'),
  breastfeeding: (logs: LogEntry[]) => activeTimers(logs).find((l) => l.payload.type === 'feed' && l.payload.method === 'breast'),
};
const feedingOn = (logs: LogEntry[], side: 'left' | 'right') => {
  const feed = runningTimer.breastfeeding(logs)?.payload;
  return onOff(feed?.type === 'feed' && feed.timerSide === side);
};

/** Every entity a child gets. The keys are part of entity ids and topics: renaming one breaks people's automations. */
export const ENTITIES = {
  // Timers and buttons (commands.ts)
  sleep: { platform: 'switch', name: 'type.sleep', icon: 'mdi:sleep', state: (c) => onOff(!!runningTimer.sleep(c.logs)) },
  breastfeeding_left: { platform: 'switch', name: 'ha.breastfeedingLeft', icon: 'mdi:mother-nurse', state: (c) => feedingOn(c.logs, 'left') },
  breastfeeding_right: { platform: 'switch', name: 'ha.breastfeedingRight', icon: 'mdi:mother-nurse', state: (c) => feedingOn(c.logs, 'right') },
  tummy_time: { platform: 'switch', name: 'activity.tummy_time', icon: 'mdi:baby', state: (c) => onOff(!!runningTimer.tummy_time(c.logs)) },
  pumping: { platform: 'switch', name: 'type.pumping', icon: 'mdi:cup-water', state: (c) => onOff(!!runningTimer.pumping(c.logs)) },
  wet_diaper: { platform: 'button', name: 'ha.wetDiaper', icon: 'mdi:water' },
  dirty_diaper: { platform: 'button', name: 'ha.dirtyDiaper', icon: 'mdi:emoticon-poop' },
  wet_and_dirty_diaper: { platform: 'button', name: 'ha.bothDiaper', icon: 'mdi:paper-roll' },
  undo: { platform: 'button', name: 'ha.undo', icon: 'mdi:undo' },

  // Sleep
  asleep_since: { platform: 'sensor', name: 'ha.asleepSince', icon: 'mdi:sleep', config: TIMESTAMP, state: (c) => time(activeSleep(c.logs)?.startedAt) },
  awake_since: { platform: 'sensor', name: 'ha.awakeSince', icon: 'mdi:sleep-off', config: TIMESTAMP, state: (c) => time(activeSleep(c.logs) ? null : lastWakeAt(c.logs)) },
  next_sleep: {
    platform: 'sensor',
    name: 'ha.nextSleep',
    icon: 'mdi:bed-clock',
    config: TIMESTAMP,
    state: (c) => {
      const next = predictNextSleep(c.logs, c.child, c.now);
      return time(next && Math.round((next.earliest + next.latest) / 2 / MINUTE_MS) * MINUTE_MS);
    },
  },
  last_sleep: {
    platform: 'sensor',
    name: 'ha.lastSleep',
    icon: 'mdi:sleep',
    config: MINUTES,
    entry: (c) => lastFinished(c.logs, (l) => l.logType === 'sleep'),
    state: (c) => length(lastFinished(c.logs, (l) => l.logType === 'sleep')),
  },

  // Feeding
  last_feeding: {
    platform: 'sensor',
    name: 'ha.lastFeeding',
    icon: 'mdi:baby-bottle-outline',
    config: TIMESTAMP,
    entry: (c) => lastOfType(c.logs, 'feed'),
    state: (c) => time(lastOfType(c.logs, 'feed')?.startedAt),
  },
  next_side: {
    platform: 'sensor',
    name: 'ha.nextSide',
    icon: 'mdi:mother-nurse',
    config: { device_class: 'enum', options: ['left', 'right'] },
    state: (c) => suggestedNextSide(c.logs),
  },
  last_pumping: {
    platform: 'sensor',
    name: 'ha.lastPumping',
    icon: 'mdi:cup-water',
    config: MILLILITERS,
    entry: (c) => lastFinished(c.logs, (l) => l.logType === 'pumping'),
    state: (c) => {
      const p = lastFinished(c.logs, (l) => l.logType === 'pumping')?.payload;
      if (p?.type !== 'pumping') return null;
      return round(p.amountMl ?? (p.leftMl === undefined && p.rightMl === undefined ? undefined : (p.leftMl ?? 0) + (p.rightMl ?? 0)));
    },
  },

  // Care and health
  last_diaper: {
    platform: 'sensor',
    name: 'ha.lastDiaper',
    icon: 'mdi:paper-roll-outline',
    config: TIMESTAMP,
    entry: (c) => lastOfType(c.logs, 'diaper'),
    state: (c) => time(lastOfType(c.logs, 'diaper')?.startedAt),
  },
  last_tummy_time: {
    platform: 'sensor',
    name: 'ha.lastTummyTime',
    icon: 'mdi:baby',
    config: MINUTES,
    entry: (c) => lastFinished(c.logs, isTummyTime),
    state: (c) => length(lastFinished(c.logs, isTummyTime)),
  },
  last_medication: {
    platform: 'sensor',
    name: 'ha.lastMedication',
    icon: 'mdi:pill',
    config: TIMESTAMP,
    entry: (c) => lastOfType(c.logs, 'medication'),
    state: (c) => time(lastOfType(c.logs, 'medication')?.startedAt),
  },
  next_medication: {
    platform: 'sensor',
    name: 'ha.nextMedication',
    icon: 'mdi:pill-multiple',
    config: TIMESTAMP,
    entry: (c) => {
      const due = nextDose(c.logs, c.now);
      return due && c.logs.find((l) => l.payload === due.last);
    },
    state: (c) => time(nextDose(c.logs, c.now)?.dueAt),
  },
  temperature: {
    platform: 'sensor',
    name: 'type.temperature',
    config: measurement('°C', 'temperature'),
    entry: (c) => lastOfType(c.logs, 'temperature'),
    state: (c) => round(lastOfType(c.logs, 'temperature')?.payload.celsius),
  },
  weight: {
    platform: 'sensor',
    name: 'growth.weight',
    config: { ...measurement('kg', 'weight'), suggested_display_precision: 2 },
    entry: (c) => lastGrowth(c.logs, 'weightG').entry,
    state: (c) => {
      const grams = lastGrowth(c.logs, 'weightG').value;
      return grams === undefined ? null : grams / 1000;
    },
  },
  height: {
    platform: 'sensor',
    name: 'growth.length',
    icon: 'mdi:human-male-height',
    config: measurement('cm', 'distance'),
    entry: (c) => lastGrowth(c.logs, 'heightCm').entry,
    state: (c) => round(lastGrowth(c.logs, 'heightCm').value),
  },
  head_circumference: {
    platform: 'sensor',
    name: 'editor.head',
    icon: 'mdi:head-outline',
    config: measurement('cm', 'distance'),
    entry: (c) => lastGrowth(c.logs, 'headCm').entry,
    state: (c) => round(lastGrowth(c.logs, 'headCm').value),
  },
  last_note: {
    platform: 'sensor',
    name: 'ha.lastNote',
    icon: 'mdi:note-outline',
    config: TIMESTAMP,
    entry: (c) => lastOfType(c.logs, 'note'),
    state: (c) => time(lastOfType(c.logs, 'note')?.startedAt),
  },
  birthday: { platform: 'sensor', name: 'ha.birthday', icon: 'mdi:cake-variant', config: { device_class: 'date' }, state: (c) => c.child.birthDate },

  // Today
  sleep_today: { platform: 'sensor', name: 'ha.sleepToday', icon: 'mdi:sleep', config: MINUTES, state: (c) => minutes(c.today.sleepMs) },
  naps_today: { platform: 'sensor', name: 'ha.napsToday', icon: 'mdi:weather-sunny', config: COUNT, state: (c) => c.today.naps },
  feedings_today: { platform: 'sensor', name: 'ha.feedingsToday', icon: 'mdi:baby-bottle-outline', config: COUNT, state: (c) => c.today.feeds + c.today.solids },
  bottle_today: { platform: 'sensor', name: 'ha.bottleToday', icon: 'mdi:baby-bottle', config: MILLILITERS, state: (c) => round(c.today.bottleMl) },
  diapers_today: { platform: 'sensor', name: 'ha.diapersToday', icon: 'mdi:paper-roll-outline', config: COUNT, state: (c) => c.today.diapers },
  tummy_time_today: { platform: 'sensor', name: 'ha.tummyTimeToday', icon: 'mdi:baby', config: MINUTES, state: (c) => minutes(c.today.tummyMs) },
} satisfies Record<string, Entity>;

export type EntityKey = keyof typeof ENTITIES;
const entities = Object.entries(ENTITIES) as [EntityKey, Entity][];

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
/** Not for Home Assistant: the photo's key, this phone's file name, and a timer's inner state. */
export const HIDDEN_FIELDS = ['type', 'photoUri', 'photoBlob', 'timerSide', 'timerSideSince'];

/** An entry's fields in Home Assistant's spelling (`amount_ml`), the same names the log action takes. */
const attributes = (l: LogEntry) => ({
  start: time(l.startedAt),
  ...(l.endedAt !== null ? { end: time(l.endedAt) } : {}),
  ...Object.fromEntries(
    Object.entries(l.payload)
      .filter(([key, value]) => !HIDDEN_FIELDS.includes(key) && value !== undefined)
      .map(([key, value]) => [snake(key), value]),
  ),
});

/** Everything Home Assistant shows for a child, as one message. */
export function childState(child: Child, logs: LogEntry[], now: number) {
  const c: Context = { child, logs, now, today: dailyStats(logs, [startOfDay(now)], now)[0] };
  return Object.fromEntries(
    entities.flatMap(([key, e]) => {
      if (!e.state) return [];
      const entry = e.entry?.(c);
      return [[key, { state: e.state(c), attributes: entry ? attributes(entry) : {} }]];
    }),
  );
}

export const STATUS_TOPIC = 'subby/status';
export const LOG_TOPIC = 'subby/log';
export const stateTopic = (childId: string) => `subby/${childId}/state`;
export const commandTopic = (childId: string, key: string) => `subby/${childId}/${key}/set`;
export const discoveryTopic = (prefix: string, id: string) => `${prefix}/device/subby_${id}/config`;

const ORIGIN = { name: 'Subby', support_url: 'https://github.com/tklevenz/subby' };

const slug = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s-]+/g, '_')
    .toLowerCase();

/** Tells Home Assistant about a child: one device with all its entities (MQTT device discovery). */
export const childDiscovery = (child: Child) => ({
  device: { identifiers: [`subby_${child.id}`], name: child.name, manufacturer: 'Subby', model_id: 'child', via_device: 'subby_bridge' },
  origin: ORIGIN,
  availability_topic: STATUS_TOPIC,
  // Unreachable or read-only, the last known data still counts.
  availability_template: "{{ 'offline' if value in ['offline', 'removed'] else 'online' }}",
  components: Object.fromEntries(
    entities.map(([key, e]) => [
      key,
      {
        platform: e.platform,
        unique_id: `subby_${child.id}_${key}`,
        // English whatever the language, so automations and examples can be shared.
        default_entity_id: `${e.platform}.${slug(child.name) || child.id.slice(-12)}_${key}`,
        name: t(e.name),
        ...(e.icon ? { icon: e.icon } : {}),
        ...e.config,
        ...(e.state ? { state_topic: stateTopic(child.id), value_template: `{{ value_json.${key}.state }}` } : {}),
        ...(e.entry ? { json_attributes_topic: stateTopic(child.id), json_attributes_template: `{{ value_json.${key}.attributes | tojson }}` } : {}),
        ...(e.platform !== 'sensor' ? { command_topic: commandTopic(child.id, key) } : {}),
      },
    ]),
  ),
});

/** The bridge itself: whether it syncs. */
export const bridgeDiscovery = () => ({
  device: { identifiers: ['subby_bridge'], name: 'Subby', manufacturer: 'Subby' },
  origin: ORIGIN,
  components: {
    sync: {
      platform: 'sensor',
      unique_id: 'subby_bridge_sync',
      default_entity_id: 'sensor.subby_sync',
      name: t('ha.sync'),
      icon: 'mdi:sync',
      entity_category: 'diagnostic',
      device_class: 'enum',
      options: ['ok', 'read_only', 'unreachable', 'removed', 'error', 'offline'],
      state_topic: STATUS_TOPIC,
    },
  },
});
