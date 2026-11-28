// Tests only: the app's database in memory, for code that imports `db/client`. Node's built-in SQLite stands in for
// expo-sqlite behind Drizzle's synchronous driver (the same `db.transaction(tx => … .run())` the app relies on), and
// the real migrations build the schema. Use it as:
//
//   vi.mock('../db/client', async () => (await import('../test/memoryDb')).memoryDb());
//
// and `clearDb()` (from the mocked module's `db`) between tests.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTableRelationsHelpers, extractTablesRelationalConfig, sql } from 'drizzle-orm';
import { BetterSQLiteSession } from 'drizzle-orm/better-sqlite3/session';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { BaseSQLiteDatabase, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import * as schema from '../db/schema';

// better-sqlite3's API, as much of it as Drizzle's driver calls.
function asBetterSqlite(sqlite: DatabaseSync) {
  const bind = (params: unknown[]) => params.map((v) => (typeof v === 'boolean' ? Number(v) : v)) as SQLInputValue[];
  return {
    prepare(query: string) {
      const stmt = sqlite.prepare(query);
      const rows = <T>(read: () => T) => {
        stmt.setReturnArrays(true);
        try {
          return read();
        } finally {
          stmt.setReturnArrays(false);
        }
      };
      return {
        run: (...p: unknown[]) => stmt.run(...bind(p)),
        all: (...p: unknown[]) => stmt.all(...bind(p)),
        get: (...p: unknown[]) => stmt.get(...bind(p)),
        raw: () => ({
          all: (...p: unknown[]) => rows(() => stmt.all(...bind(p))),
          get: (...p: unknown[]) => rows(() => stmt.get(...bind(p))),
        }),
      };
    },
    transaction<A extends unknown[], R>(fn: (...args: A) => R) {
      const as = (mode: string) => (...args: A): R => {
        sqlite.exec(`BEGIN ${mode}`);
        try {
          const result = fn(...args);
          sqlite.exec('COMMIT');
          return result;
        } catch (e) {
          sqlite.exec('ROLLBACK');
          throw e;
        }
      };
      return { deferred: as('DEFERRED'), immediate: as('IMMEDIATE'), exclusive: as('EXCLUSIVE') };
    },
  };
}

/** A fresh, migrated in-memory database, shaped like the `db/client` module. */
export function memoryDb() {
  const sqlite = new DatabaseSync(':memory:');
  const dialect = new SQLiteSyncDialect();
  const tables = extractTablesRelationalConfig(schema, createTableRelationsHelpers);
  const relational = { fullSchema: schema, schema: tables.tables, tableNamesMap: tables.tableNamesMap };
  // The shim covers what the driver uses, not all of better-sqlite3.
  const session = new BetterSQLiteSession(asBetterSqlite(sqlite) as any, dialect, relational, {});
  const db = new BaseSQLiteDatabase('sync', dialect, session, relational);
  // A path, not `new URL(…)`: under happy-dom the global URL is the DOM's, which Node's file helpers refuse.
  const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), '../db/migrations');
  dialect.migrate(readMigrationFiles({ migrationsFolder }), session);
  return { db, schema, sqlite, dbEncrypted: false, initDatabase: async () => {} };
}

/** Empties every app table (between tests). */
export function clearDb(db: ReturnType<typeof memoryDb>['db']) {
  for (const table of [schema.logsTable, schema.childrenTable, schema.settingsTable, schema.remindersTable]) {
    db.run(sql`DELETE FROM ${table}`);
  }
}
