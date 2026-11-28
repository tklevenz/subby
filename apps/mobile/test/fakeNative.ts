// Tests only: a stand-in for a native module the app loads lazily with `require` (through `optionalModule`), which
// vi.mock doesn't reach. The fake goes into Node's require cache, as resolved from the file that requires it.
import { createRequire } from 'node:module';

/**
 * Makes `require(name)` in the module at `from` (a file URL, or an absolute path) return `exports`. Call it before
 * importing that module. Under happy-dom pass a path: a test file's `import.meta.url` is an http:// URL there, and
 * the global URL is the DOM's.
 */
export function fakeNativeModule(from: URL | string, name: string, exports: object) {
  const require = createRequire(String(from));
  const path = require.resolve(name);
  require.cache[path] = { id: path, filename: path, loaded: true, exports } as unknown as NodeJS.Module;
}
