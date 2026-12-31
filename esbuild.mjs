// Build script: bundles the extension host code and the Mermaid library for the webviews.
import * as esbuild from 'esbuild';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * Bundles Mermaid as one module that webviews import on first use. Splitting it by diagram type
 * was measured (`npm run bench`) and did not open previews any faster. Its layout engine is the
 * exception: it becomes a file of its own, so that it can also run in a worker.
 */
async function buildMermaid() {
  rmSync('media/vendor', { recursive: true, force: true });
  mkdirSync('media/vendor', { recursive: true });
  await esbuild.build({
    entryPoints: ['src/webview/mermaid.js'],
    alias: { 'elkjs/lib/elk.bundled.js': './src/webview/elk.js' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    outfile: 'media/vendor/mermaid.js',
    logLevel: 'warning',
  });
  // elkjs is a dependency of Mermaid, so the copy Mermaid would use is the one to ship.
  const fromMermaid = createRequire(import.meta.resolve('mermaid'));
  const engine = readFileSync(fromMermaid.resolve('elkjs/lib/elk-worker.min.js'), 'utf8');
  writeFileSync('media/vendor/elk.js', `export default function (module, exports, self, document) {\n${engine}\n}\n`);
}

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
});

await buildMermaid();
if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
