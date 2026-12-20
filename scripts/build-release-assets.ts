import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const adapters = new URL('../adapters/', import.meta.url);
const setup = new URL('../SETUP.md', import.meta.url);
const compose = new URL('../compose.yaml', import.meta.url);
const version = new URL('../VERSION', import.meta.url);
const run = promisify(execFile);

export async function buildReleaseAssets(output: string): Promise<void> {
  await mkdir(output, { recursive: true });
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'mcp-thing-release-'));
  const pluginName = 'mcp-thing-claude-code';
  const plugin = join(scratch.path, pluginName);
  await mkdir(plugin);
  await Promise.all(['.claude-plugin', 'hooks'].map((name) => cp(new URL(`claude-code/${name}`, adapters), join(plugin, name), { recursive: true })));
  const bundles = {
    'pi/extension.ts': join(output, 'mcp-thing-pi.mjs'),
    'pi/intercom.ts': join(output, 'mcp-thing-pi-intercom.mjs'),
    'opencode/index.ts': join(output, 'mcp-thing-opencode.mjs'),
    'codex/index.ts': join(output, 'mcp-thing-codex.mjs'),
    'claude-code/watch.ts': join(plugin, 'watch.mjs'),
  };
  await Promise.all(Object.entries(bundles).map(([source, outfile]) => build({
    entryPoints: [fileURLToPath(new URL(source, adapters))],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'warning',
  })));
  await run('tar', ['-czf', join(output, `${pluginName}.tar.gz`), '-C', scratch.path, pluginName]);
  const guide = await readFile(setup, 'utf8');
  if (!guide.includes('@VERSION@')) throw new Error('SETUP.md must contain @VERSION@ for release rendering');
  const releaseVersion = (await readFile(version, 'utf8')).trim();
  await Promise.all([
    copyFile(compose, join(output, 'compose.yaml')),
    writeFile(join(output, 'SETUP.md'), guide.replaceAll('@VERSION@', releaseVersion)),
  ]);
}

if (import.meta.main) await buildReleaseAssets(fileURLToPath(new URL('../dist/release/', import.meta.url)));
