import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `pnpm coverage`: every source file counts, also those no test loads.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['**/*.test.ts'],
      reporter: ['text-summary', 'html', 'json-summary'],
    },
  },
});
