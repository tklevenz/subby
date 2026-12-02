// The real server on a throwaway database, for the app's sync tests (apps/mobile/test/syncServer.ts starts it as a
// child process). Prints `READY <url>` once listening, or `NO_POSTGRES` and exits when the dev database isn't
// running. Drops its database and photo folder when stdin closes (the test process ended) or on SIGTERM.
// `--hosted`: as sync.subby.baby (trials, device limits); otherwise self-hosted.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { createApp } from '../src/app';

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://subby:subby@localhost:54329/subby';
const dbName = `kl_app_${randomUUID().replace(/-/g, '')}`;
const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {}, connect_timeout: 3 });

if (!(await admin`select 1`.then(() => true, () => false))) {
  console.log('NO_POSTGRES');
  await admin.end();
  process.exit(0);
}

const hosted = process.argv.includes('--hosted');
const blobDir = mkdtempSync(join(tmpdir(), 'kl-app-blobs-'));
await admin.unsafe(`create database ${dbName}`);
const app = await createApp({
  databaseUrl: ADMIN_URL.replace(/\/[^/]+$/, `/${dbName}`),
  port: 0,
  mode: hosted ? 'hosted' : 'self',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  blobs: { kind: 'disk', dir: blobDir },
  rateLimit: false,
  trustProxy: false,
  stores: { google: null, apple: null, test: false },
  push: { kind: 'none' },
});
await app.listen({ port: 0, host: '127.0.0.1' });
console.log(`READY ${(await app.getUrl()).replace('[::1]', '127.0.0.1')}`);

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await app.close().catch(() => {});
  await admin.unsafe(`drop database if exists ${dbName} with (force)`).catch(() => {});
  await admin.end();
  rmSync(blobDir, { recursive: true, force: true });
  process.exit(0);
}
process.stdin.on('close', () => void close());
process.stdin.resume();
process.on('SIGTERM', () => void close());
