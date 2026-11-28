import { configDefaults, defineConfig } from 'vitest/config';

// ios/ and android/ are generated; Xcode checks out Swift packages (with their own JS tests) under ios/build.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'ios/**', 'android/**'],
    // `pnpm coverage`: every source file counts, also those no test loads.
    coverage: {
      provider: 'v8',
      include: ['{app,components,db,features,modules,store,theme}/**/*.{ts,tsx}'],
      exclude: ['**/*.test.{ts,tsx}', '**/*.d.ts', 'db/migrations/**', 'modules/*/android/**', 'modules/*/ios/**'],
      reporter: ['text-summary', 'html', 'json-summary'],
    },
  },
});
