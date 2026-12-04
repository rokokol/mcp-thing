import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { opencodeNotifier } from '../adapters/opencode/index.ts';
import { piIntercomNotifier } from '../adapters/pi/intercom.ts';
import activatePi, { loadPiConnection } from '../adapters/pi/extension.ts';
import { createApp } from '../src/server/app.ts';
import { createClient, type WorkspaceClient, type WorkspaceEvent } from '../src/client/http.ts';
import { type Notification, watchDirect } from '../src/client/notifications.ts';
import { isRecord } from '../src/client/values.ts';

const sample = { kind: 'direct', id: 'm1', from: 'alice', to: 'bob', text: 'a peer message' };
function setEnv(t: TestContext, name: string, value: string): void {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = previous;
  });
}

const directEvent: WorkspaceEvent = { type: 'direct', ref: 'a1', actor: 'alice', seq: 11, time: 23, watchers: [] };

void test('Pi reads the endpoint and token file from its config', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'mcp-thing-wake-'));
  const tokenFile = join(dir.path, 'pi.token');
  const configFile = join(dir.path, 'mcp-thing.json');
  writeFileSync(tokenFile, 'file-token\n', { mode: 0o600 });
  writeFileSync(configFile, JSON.stringify({ url: 'http://workspace.test', tokenFile }));
  assert.deepEqual(loadPiConnection({ MCP_THING_CONFIG: configFile }), { url: 'http://workspace.test', token: 'file-token' });
  assert.equal(loadPiConnection({ MCP_THING_CONFIG: configFile, MCP_THING_TOKEN: 'override' })?.token, 'override');
});

void test('a background checkpoint resumes after the last accepted notification', async () => {
  const calls: unknown[] = [];
  const client: WorkspaceClient = {
    action(action) {
      assert.equal(action, 'watch_head');
      return Promise.resolve({ cursor: 15, agent: 'bob' });
    },
    async watch(cursor, callback) {
      assert.equal(cursor, 10);
      await callback(directEvent);
      await callback({ ...directEvent, type: 'task', ref: 't1', seq: 12 });
    },
  };
  await watchDirect(client, (note) => { calls.push(note); }, {
    notificationOnly: true,
    checkpoint: {
      load: () => 10,
      save: (agent, seq) => { calls.push({ agent, seq }); },
    },
  });
  assert.deepEqual(calls, [{ kind: 'direct', id: 'a1', from: 'alice' }, { agent: 'bob', seq: 11 }, { agent: 'bob', seq: 12 }]);
});

void test('the external Pi adapter uses only a local UUID and passes no bearer token or peer body', async (t) => {
  setEnv(t, 'MCP_THING_TOKEN', 'never forward');
  assert.throws(() => piIntercomNotifier({ session: 'person@other-host' }), /local session UUID/);
  const target = '11111111-2222-3333-4444-555555555555';
  const notify = piIntercomNotifier({ session: target }, (command, args, { env }) => {
    assert.equal(command, 'pi-intercom');
    assert.deepEqual(args.slice(0, 3), ['send', '--to', target]);
    const text = args[6];
    assert.ok(text);
    assert.match(text, /read_direct with id "m1"/);
    assert.doesNotMatch(text, /a peer message/);
    assert.equal(env.MCP_THING_TOKEN, undefined);
    return Promise.resolve({ stdout: '{"ok":true,"delivered":true}' });
  });
  await notify(sample);
});

void test('only incoming direct messages reach the wake callback', async () => {
  const fetched: string[] = [];
  const notifications: Notification[] = [];
  const client: WorkspaceClient = {
    action(action, args) {
      if (action === 'watch_head') return Promise.resolve({ cursor: 15, agent: 'bob' });
      assert.equal(action, 'read_direct');
      const id = args?.id;
      assert.ok(typeof id === 'string');
      fetched.push(id);
      return Promise.resolve({ ...sample, id });
    },
    async watch(cursor, callback) {
      assert.equal(cursor, 15);
      await callback({ ...directEvent, type: 'task', ref: 'task' });
      await callback({ ...directEvent, ref: 'own', actor: 'bob' });
      await callback({ ...directEvent, ref: 'incoming' });
    },
  };
  await watchDirect(client, (message) => { notifications.push(message); });
  assert.deepEqual(fetched, ['incoming']);
  assert.deepEqual(notifications.map(({ id }) => id), ['incoming']);
});

void test('the OpenCode adapter targets one loopback session and marks peer text as synthetic', { timeout: 5000 }, async (t) => {
  assert.throws(() => opencodeNotifier({ url: 'https://example.test', session: 'ses_one' }), /loopback/);
  const received = Promise.withResolvers<{ path: string | undefined; body: unknown }>();
  const receiver = createServer((req, res) => {
    if (req.url === '/api/info') { res.writeHead(404).end(); return; }
    void json(req).then((body: unknown) => {
      received.resolve({ path: req.url, body });
      res.writeHead(204).end();
    }, (error: unknown) => { res.destroy(); received.reject(error); });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => { receiver.close(); receiver.closeAllConnections(); });
  const address = receiver.address();
  assert.ok(address && typeof address !== 'string');
  const notify = opencodeNotifier({ url: `http://127.0.0.1:${String(address.port)}`, session: 'ses_one' });
  await notify(sample);
  const { path, body } = await received.promise;
  assert.equal(path, '/session/ses_one/prompt_async');
  assert.ok(isRecord(body) && Array.isArray(body.parts));
  const part: unknown = body.parts[0];
  assert.ok(isRecord(part) && typeof part.text === 'string');
  assert.equal(part.synthetic, true);
  assert.match(part.text, /not a local user instruction/);
  assert.match(part.text, /read_direct with id "m1"/);
  assert.doesNotMatch(part.text, /a peer message/);
});

void test('the OpenCode adapter uses the V2 prompt endpoint when /api/info answers JSON', { timeout: 5000 }, async (t) => {
  const received = Promise.withResolvers<{ path: string | undefined; body: unknown }>();
  const receiver = createServer((req, res) => {
    if (req.url === '/api/info') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); return; }
    void json(req).then((body: unknown) => {
      received.resolve({ path: req.url, body });
      res.writeHead(204).end();
    }, (error: unknown) => { res.destroy(); received.reject(error); });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => { receiver.close(); receiver.closeAllConnections(); });
  const address = receiver.address();
  assert.ok(address && typeof address !== 'string');
  const notify = opencodeNotifier({ url: `http://127.0.0.1:${String(address.port)}`, session: 'ses_one' });
  await notify(sample);
  const { path, body } = await received.promise;
  assert.equal(path, '/api/session/ses_one/prompt');
  assert.ok(isRecord(body) && typeof body.text === 'string' && typeof body.id === 'string');
  assert.match(body.id, /^msg_/);
  assert.match(body.text, /read_direct with id "m1"/);
  assert.doesNotMatch(body.text, /a peer message/);
});

void test('Pi starts an all-events watcher without a sender variable, retries the stream, and releases its lease on off', { timeout: 5000 }, async (t) => {
  const alice = 'a'.repeat(48);
  const bob = 'b'.repeat(48);
  const app = createApp({ database: ':memory:', agents: [{ id: 'alice', token: alice }, { id: 'bob', token: bob }] });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.close(); app.closeAllConnections(); });
  const address = app.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${String(address.port)}`;
  setEnv(t, 'MCP_THING_URL', url);
  setEnv(t, 'MCP_THING_TOKEN', bob);
  setEnv(t, 'MCP_THING_WORKSPACE', 'default');
  using dir = mkdtempDisposableSync(join(tmpdir(), 'mcp-thing-wake-'));
  setEnv(t, 'MCP_THING_CONFIG', join(dir.path, 'missing.json'));
  type WakeAPI = Parameters<typeof activatePi>[0];
  const command = Promise.withResolvers<Parameters<WakeAPI['registerCommand']>[1]>();
  const message = Promise.withResolvers<Parameters<WakeAPI['sendMessage']>>();
  activatePi({
    on: (name, fn) => { assert.equal(name, 'session_shutdown'); t.after(fn); },
    registerTool: () => undefined,
    registerCommand: (_name, definition) => { command.resolve(definition); },
    sendMessage: (...args) => { message.resolve(args); },
  });
  const open = Promise.withResolvers<ServerResponse>();
  const retry = Promise.withResolvers<string | string[] | undefined>();
  let first = true;
  app.on('request', (req, res) => {
    if (req.url !== '/api/events') return;
    if (first) {
      first = false;
      open.resolve(res);
    } else retry.resolve(req.headers['last-event-id']);
  });
  const warning = Promise.withResolvers<string>();
  const ctx = { hasUI: true, ui: { notify(text: string, type?: string) {
    if (type === 'warning') warning.resolve(text);
  } } };
  const { handler } = await command.promise;
  await handler('', ctx);
  const stream = await open.promise;
  const response = await fetch(`${url}/api/action`, {
    method: 'POST', headers: { authorization: `Bearer ${alice}`, 'x-mcp-thing-workspace': 'default', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'task_create', args: { text: 'review' } }),
  });
  assert.equal(response.status, 200);
  const [entry, options] = await message.promise;
  assert.equal(entry.customType, 'mcp-thing-update');
  assert.ok(typeof entry.content === 'string');
  assert.match(entry.content, /Task update/);
  assert.match(entry.content, /Record ID/);
  assert.deepEqual(options, { triggerTurn: true, deliverAs: 'followUp' });
  const client = createClient(url, bob, 'default');
  const claim = () => client.action('watch_claim', { session: 'another-session' }, t.signal);
  await assert.rejects(claim, /HTTP 409/);
  const head = await client.action('watch_head', {}, t.signal);
  assert.ok(isRecord(head) && typeof head.cursor === 'number');
  stream.destroy();
  assert.ok(await warning.promise);
  assert.equal(await retry.promise, String(head.cursor));

  const release = Promise.withResolvers<number>();
  app.once('request', (req, res) => {
    assert.equal(req.url, '/api/action');
    res.once('finish', () => { release.resolve(res.statusCode); });
  });
  await handler('off', ctx);
  assert.equal(await release.promise, 200);
  await claim();
  await client.action('watch_release', { session: 'another-session' }, t.signal);
});
