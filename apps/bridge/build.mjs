// Production build: one file with every dependency in it, so the image needs only Node.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.cjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  // CommonJS: mqtt and ws `require` Node's own modules, which an ES module bundle can't.
  format: 'cjs',
  logLevel: 'warning',
});
