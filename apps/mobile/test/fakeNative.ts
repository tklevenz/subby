// Tests only: a stand-in for a native module the app loads lazily with `require` (through `optionalModule`), which
// vi.mock doesn't reach. The fake goes into Node's require cache, as resolved from the file that requires it.
import { createRequire } from 'node:module';

/** Makes `require(name)` in the module at `from` (a file URL) return `exports`. Call it before importing that module. */
export function fakeNativeModule(from: URL, name: string, exports: object) {
  const require = createRequire(from);
  const path = require.resolve(name);
  require.cache[path] = { id: path, filename: path, loaded: true, exports } as unknown as NodeJS.Module;
}
