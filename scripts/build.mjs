// Bundle the extension (and, with --tests, the tests) with esbuild. The Anthropic SDK is bundled
// in, so the packaged extension needs no node_modules.
import * as esbuild from 'esbuild';
import { readdirSync } from 'node:fs';

const args = new Set(process.argv.slice(2));
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['vscode'], logLevel: 'info' };

if (args.has('--tests')) {
  const tests = readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`);
  await esbuild.build({ ...common, entryPoints: tests, outdir: 'out/test', sourcemap: 'inline' });
} else {
  const options = {
    ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js',
    minify: args.has('--production'), sourcemap: !args.has('--production'),
  };
  if (args.has('--watch')) await (await esbuild.context(options)).watch();
  else await esbuild.build(options);
}
