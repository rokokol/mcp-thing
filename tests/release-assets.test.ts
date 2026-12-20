import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtempDisposable, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildReleaseAssets } from '../scripts/build-release-assets.ts';

void test('the release contains a matching setup guide, pinned Compose file, and standalone harness downloads', { timeout: 15_000 }, async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'mcp-thing-assets-'));
  const output = join(scratch.path, 'assets');
  await buildReleaseAssets(output);
  const files = await readdir(output);
  const guide = await readFile(join(output, 'SETUP.md'), 'utf8');
  const compose = await readFile(join(output, 'compose.yaml'), 'utf8');
  const releaseTag = `v${(await readFile(new URL('../VERSION', import.meta.url), 'utf8')).trim()}`;
  assert.deepEqual(files.sort(), ['SETUP.md', 'compose.yaml', 'mcp-thing-claude-code.tar.gz', 'mcp-thing-codex.mjs', 'mcp-thing-opencode.mjs', 'mcp-thing-pi-intercom.mjs', 'mcp-thing-pi.mjs']);
  assert.equal(compose, await readFile(new URL('../compose.yaml', import.meta.url), 'utf8'));
  assert.match(compose, /image:.*MCP_THING_VERSION/);
  assert.doesNotMatch(compose, /^\s+build:/m);
  assert.ok(guide.includes(`export MCP_THING_VERSION="${releaseTag}"`));
  assert.ok(guide.includes(`/releases/download/${releaseTag}/compose.yaml`));
  assert.ok(guide.includes(`/releases/download/${releaseTag}/SETUP.md`));
  assert.doesNotMatch(guide, /@VERSION@/);
  assert.equal(guide, await readFile(new URL('../SETUP.md', import.meta.url), 'utf8').then((text) => text.replaceAll('@VERSION@', releaseTag.slice(1))));
  for (const file of files.filter((name) => name !== 'SETUP.md')) {
    assert.ok(guide.includes('`' + file + '`'), `No download instructions for ${file}`);
    if (file.endsWith('.mjs')) {
      execFileSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', `./${file}`], { cwd: output });
    }
  }
  const extracted = join(scratch.path, 'extracted');
  await mkdir(extracted);
  execFileSync('tar', ['-xzf', join(output, 'mcp-thing-claude-code.tar.gz'), '-C', extracted]);
  const plugin = join(extracted, 'mcp-thing-claude-code');
  const manifest: unknown = JSON.parse(await readFile(join(plugin, '.claude-plugin/plugin.json'), 'utf8'));
  assert.ok(manifest && typeof manifest === 'object' && 'name' in manifest);
  const hooks: unknown = JSON.parse(await readFile(join(plugin, 'hooks/hooks.json'), 'utf8'));
  assert.deepEqual(hooks, { modules: ['./register.ts'] });
  execFileSync(process.execPath, ['--input-type=module', '-e', 'const mod = await import("./hooks/register.ts"); if (typeof mod.register !== "function") process.exit(1); await import("./watch.mjs")'], { cwd: plugin });
});
