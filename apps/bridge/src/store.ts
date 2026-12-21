import { DatabaseSync } from 'node:sqlite';
import type { Child, LogEntry } from '@subby/shared';
import type { DeviceLogEntry, RestoreFloor } from '@subby/shared/crypto';
import { compareVersions, type RecordKind } from '@subby/shared/sync';
import type { ChildBody, DeviceBody, LogBody } from '@subby/shared/sync/bodies';

/** The family this bridge is a device of, its keys, and how far it has synced. */
export type Family = {
  server: string;
  familyId: string;
  deviceId: string;
  /** This device's identity (base64url). */
  seed: string;
  /** Family keys by epoch (base64url). */
  keys: Record<number, string>;
  /** The device log as last verified: a server may never show an older one. */
  log: DeviceLogEntry[];
  lastSeq: number;
  /** See `pulledEpochs` and `belowFloors` in shared, and `pull` in sync.ts. */
  pulledEpochs: number;
  restoreGen: number;
  floors: RestoreFloor[];
  resyncedAt: number;
};

export type Row = {
  id: string;
  kind: RecordKind;
  updatedAt: number;
  /** The device that wrote this version. */
  deviceId: string;
  deleted: boolean;
  /** Written here and not on the server yet. */
  pending: boolean;
  /** Logged by this bridge in the first place (what Undo may delete). */
  own: boolean;
  /** Null when deleted. */
  body: ChildBody | LogBody | DeviceBody | null;
};

/** The family's data, decrypted: all of it in memory, every change written through to SQLite. */
export class Store {
  private readonly db: DatabaseSync;
  private readonly rows = new Map<string, Row>();
  family: Family | null = null;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      pragma journal_mode = wal;
      pragma busy_timeout = 5000;
      create table if not exists family (id integer primary key check (id = 1), json text not null);
      create table if not exists rows (id text primary key, json text not null);
    `);
    this.load();
  }

  /** Reads everything again: `pair` runs as a process of its own and writes the family. */
  load() {
    const family = this.db.prepare('select json from family').get() as { json: string } | undefined;
    this.family = family ? (JSON.parse(family.json) as Family) : null;
    this.rows.clear();
    for (const { json } of this.db.prepare('select json from rows').all() as { json: string }[]) {
      const row = JSON.parse(json) as Row;
      this.rows.set(row.id, row);
    }
  }

  close() {
    this.db.close();
  }

  /** Writes rows and the family's progress in one transaction, so a crash never loses a page it counted as pulled. */
  save(rows: Row[], family: Partial<Family> = {}) {
    // Nothing to write (most sync runs): no transaction, so an SD card isn't written every few minutes.
    if (!rows.length && !Object.keys(family).length) return;
    const next = { ...this.family, ...family } as Family;
    this.db.exec('begin immediate');
    try {
      const put = this.db.prepare('insert or replace into rows (id, json) values (?, ?)');
      for (const row of rows) put.run(row.id, JSON.stringify(row));
      this.db.prepare('insert or replace into family (id, json) values (1, ?)').run(JSON.stringify(next));
      this.db.exec('commit');
    } catch (e) {
      this.db.exec('rollback');
      throw e;
    }
    // As they read back (without `undefined` fields), so memory and disk never differ.
    for (const row of rows) this.rows.set(row.id, JSON.parse(JSON.stringify(row)) as Row);
    this.family = next;
  }

  get(id: string) {
    return this.rows.get(id);
  }

  /** The pulled rows that beat what's here (the newest edit wins, as on the server). */
  newer(rows: Row[]): Row[] {
    const best = new Map<string, Row>();
    for (const row of rows) {
      const current = best.get(row.id) ?? this.rows.get(row.id);
      if (!current || compareVersions(row, current) > 0) best.set(row.id, { ...row, own: this.rows.get(row.id)?.own ?? false });
    }
    return [...best.values()];
  }

  pending(): Row[] {
    return [...this.rows.values()].filter((r) => r.pending);
  }

  writtenBy(deviceId: string): Row[] {
    return [...this.rows.values()].filter((r) => r.deviceId === deviceId);
  }

  children(): Child[] {
    return [...this.rows.values()]
      .filter((r) => r.kind === 'child' && !r.deleted)
      .map((r) => ({ ...(r.body as ChildBody), ...local(r), photoUri: null }))
      .sort((a, b) => a.birthDate.localeCompare(b.birthDate));
  }

  deletedChildren(): string[] {
    return [...this.rows.values()].filter((r) => r.kind === 'child' && r.deleted).map((r) => r.id);
  }

  /** A child's entries, newest first (what the shared domain code expects). */
  logs(childId: string): LogEntry[] {
    return [...this.rows.values()]
      .filter((r) => r.kind === 'log' && !r.deleted && (r.body as LogBody).childId === childId)
      .map((r) => ({ ...(r.body as LogBody), ...local(r) }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }
}

const local = (r: Row) => ({
  id: r.id,
  updatedAt: r.updatedAt,
  isDeleted: false,
  syncStatus: r.pending ? ('pending' as const) : ('synced' as const),
  importRef: null,
});
