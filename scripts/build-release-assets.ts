import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const adapters = new URL('../adapters/', import.meta.url);
const setup = new URL('../SETUP.md', import.meta.url);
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
  await copyFile(setup, join(output, 'SETUP.md'));
}

if (import.meta.main) await buildReleaseAssets(fileURLToPath(new URL('../dist/release/', import.meta.url)));
