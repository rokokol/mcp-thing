import { cp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const source = new URL('../src/dashboard/', import.meta.url);
const target = new URL('../dist/dashboard/', import.meta.url);
await mkdir(target, { recursive: true });
await build({
  entryPoints: [fileURLToPath(new URL('index.ts', source))],
  outfile: fileURLToPath(new URL('dashboard.js', target)),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2024',
  minify: true,
  logLevel: 'warning',
});
await Promise.all(['index.html', 'style.css', 'favicon.svg'].map((name) => cp(new URL(name, source), new URL(name, target))));
