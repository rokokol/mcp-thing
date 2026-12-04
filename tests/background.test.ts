import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fileCheckpoint, runBackground } from '../adapters/background.ts';
import { createClient, listWorkspaces } from '../src/client/http.ts';
import { isRecord } from '../src/client/values.ts';
import { createApp } from '../src/server/app.ts';

const workspace = 'http://workspace.test';

void test('a new checkpoint stores the initial cursor and can resume from a later accepted event', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'mcp-thing-checkpoint-'));
  const path = join(dir.path, 'state', 'cursor');
  const checkpoint = fileCheckpoint(path, workspace);
  assert.equal(await checkpoint.load('bob', 3), 3);
  assert.equal(await fileCheckpoint(path, workspace).load('bob', 8), 3);
  await checkpoint.save('bob', 6);
  assert.equal(await fileCheckpoint(path, workspace).load('bob', 8), 6);
  assert.equal((await stat(path)).mode & 0o077, 0);
  assert.equal((await stat(join(dir.path, 'state'))).mode & 0o077, 0);
});

void test('a checkpoint refuses the wrong workspace, agent, or cursor and leaves the saved state intact', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'mcp-thing-checkpoint-'));
  const path = join(dir.path, 'cursor');
  const checkpoint = fileCheckpoint(path, workspace);
  await checkpoint.save('bob', 6);
  await assert.rejects(fileCheckpoint(path, 'http://other.test').load('bob', 8), /checkpoint does not match/i);
  await assert.rejects(checkpoint.load('alice', 8), /checkpoint does not match/i);
  await assert.rejects(checkpoint.load('bob', 5), /checkpoint does not match/i);
  assert.equal(await checkpoint.load('bob', 8), 6);
  await writeFile(path, JSON.stringify({ workspace, agent: 'bob', seq: '6' }));
  await assert.rejects(checkpoint.load('bob', 8), /checkpoint does not match/i);
  await writeFile(path, '{');
  await assert.rejects(checkpoint.load('bob', 8), SyntaxError);
});

async function listen(t: TestContext, server: Server): Promise<string> {
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: t.signal });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${String(address.port)}`;
}

void test('the background command claims the watcher lease, delivers an event, then releases the lease on SIGTERM', { timeout: 5000 }, async (t) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'mcp-thing-background-'));
  const token = { alice: 'a'.repeat(48), bob: 'b'.repeat(48) };
  const app = createApp({ database: ':memory:', agents: Object.entries(token).map(([id, value]) => ({ id, token: value })) });
  const watchReady = Promise.withResolvers<null>();
  app.on('request', (req) => { if (req.url === '/api/events') watchReady.resolve(null); });
  const origin = await listen(t, app);
  const delivered = Promise.withResolvers<unknown>();
  const receiver = await listen(t, createServer((req, res) => {
    if (req.url === '/api/info') { res.writeHead(404).end(); return; }
    void json(req).then((body: unknown) => {
      res.writeHead(204).end();
      delivered.resolve(body);
    }, (error: unknown) => { res.destroy(); delivered.reject(error); });
  }));
  const cursorPath = join(dir.path, 'state', 'cursor');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../adapters/opencode/index.ts', import.meta.url))], {
    env: { ...process.env, MCP_THING_URL: origin, MCP_THING_TOKEN: token.bob, MCP_THING_WORKSPACE: 'default', MCP_THING_STATE: cursorPath,
      OPENCODE_URL: receiver, OPENCODE_SESSION: 'ses_fixture' },
    stdio: 'inherit',
  });
  const stopped = once(child, 'exit', { signal: t.signal }).then((result: unknown[]) => ({ code: result[0] }));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  await Promise.race([watchReady.promise, stopped]).then((result) => { assert.equal(result, null); });
  const bob = createClient(origin, token.bob, 'default');
  const claim = () => bob.action('watch_claim', { session: 'test-claim' }, t.signal);
  await assert.rejects(claim, /HTTP 409/);
  const sent = await createClient(origin, token.alice, 'default').action('direct', { to: 'bob', text: 'Confidential body' }, t.signal);
  assert.ok(isRecord(sent) && typeof sent.id === 'string');
  const body = await Promise.race([delivered.promise, stopped]);
  assert.ok(isRecord(body) && Array.isArray(body.parts));
  const part: unknown = body.parts[0];
  assert.ok(isRecord(part) && typeof part.text === 'string');
  assert.ok(part.text.includes(sent.id));
  assert.ok(!part.text.includes('Confidential body'));
  assert.ok(child.kill('SIGTERM'));
  assert.equal((await stopped).code, 0);
  await claim();
  const state = await bob.action('watch_head', {}, t.signal);
  assert.ok(isRecord(state) && typeof state.cursor === 'number');
  assert.ok(await fileCheckpoint(cursorPath, `${origin}/default`).load('bob', state.cursor) > 0);
  await bob.action('watch_release', { session: 'test-claim' }, t.signal);
});


void test('a background watcher needs an explicit workspace when the token allows several', async (t) => {
  const token = 'c'.repeat(48);
  const app = createApp({
    database: ':memory:', workspaces: ['one', 'two'],
    agents: [{ id: 'bob', token, workspaces: ['one', 'two'] }],
  });
  const origin = await listen(t, app);
  await assert.rejects(runBackground(() => undefined, { MCP_THING_URL: origin, MCP_THING_TOKEN: token }), /MCP_THING_WORKSPACE/);
  await assert.rejects(runBackground(() => undefined, { MCP_THING_URL: origin, MCP_THING_TOKEN: token, MCP_THING_WORKSPACE: 'three' }), /not allowed/);
  await assert.rejects(listWorkspaces(origin, 'x'.repeat(48)), /HTTP 401/);
});

void test('an invalid workspace list response is refused', async (t) => {
  const receiver = await listen(t, createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); }));
  await assert.rejects(listWorkspaces(receiver, 'x'.repeat(48)), /Invalid workspace list/);
});
