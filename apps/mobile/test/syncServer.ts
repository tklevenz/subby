// Tests only: the real sync server (apps/server) on a throwaway database, as a child process, for tests of the app's
// sync code end to end. Needs the dev Postgres (`cd apps/server && pnpm db:up`); without it `startSyncServer`
// resolves to null and the tests are skipped (with a warning, like the server's own e2e tests).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export type SyncServer = { url: string; stop: () => Promise<void> };

/** `hosted`: as sync.subby.baby (trials, device limits); otherwise self-hosted. */
export async function startSyncServer({ hosted = false } = {}): Promise<SyncServer | null> {
  const cwd = fileURLToPath(new URL('../../server', import.meta.url));
  const child = spawn(`${cwd}/node_modules/.bin/tsx`, ['test/serveForApp.ts', ...(hosted ? ['--hosted'] : [])], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const line = await new Promise<string>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (l) => (l.startsWith('READY ') || l === 'NO_POSTGRES') && resolve(l));
    child.once('exit', (code) => reject(new Error(`The sync server exited (${code}) before it was ready`)));
  });
  if (line === 'NO_POSTGRES') {
    console.warn('\n⚠ App sync e2e tests SKIPPED: no Postgres. Run `pnpm --filter @subby/server db:up`.\n');
    return null;
  }
  return {
    url: line.slice('READY '.length),
    // Closing its stdin makes it drop its database and exit.
    stop: async () => {
      child.stdin.end();
      await exited;
    },
  };
}
