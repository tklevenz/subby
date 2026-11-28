import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // One server and database per file; keep files sequential so they don't fight over ports or Postgres.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // `pnpm coverage`: every source file counts, also those no test loads. Needs the dev Postgres for the e2e tests.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['**/*.test.ts'],
      reporter: ['text-summary', 'html', 'json-summary'],
    },
  },
});
