import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { opencodeNotifier } from './opencode-wake.mjs';
import { piIntercomNotifier } from './pi-intercom-wake.mjs';
import activatePi, { loadPiConnection } from './pi-wake.ts';
import { createApp } from './server.mjs';
import { watchDirect } from './watcher.mjs';

const sample = { id: 'm1', from: 'alice', to: 'bob', text: 'a peer message' };

test('Pi reads the endpoint and token file from its config', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-thing-wake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'pi.token');
  const configFile = join(dir, 'mcp-thing.json');
  writeFileSync(tokenFile, 'file-token\n', { mode: 0o600 });
  writeFileSync(configFile, JSON.stringify({ url: 'http://workspace.test', tokenFile }));
  assert.deepEqual(loadPiConnection({ MCP_THING_CONFIG: configFile }), { url: 'http://workspace.test', token: 'file-token' });
  assert.equal(loadPiConnection({ MCP_THING_CONFIG: configFile, MCP_THING_TOKEN: 'override' }).token, 'override');
});

test('a background checkpoint resumes after the last accepted notification', async () => {
  const calls = [];
  const client = {
    async action(action) {
      assert.equal(action, 'watch_head');
      return { cursor: 15, agent: 'bob' };
    },
    async watch(cursor, callback) {
      assert.equal(cursor, 10);
      await callback({ type: 'direct', ref: 'a1', actor: 'alice', seq: 11 });
      await callback({ type: 'task', ref: 't1', actor: 'alice', seq: 12 });
    },
  };
  await watchDirect(client, (note) => calls.push(note), {
    notificationOnly: true,
    checkpoint: {
      load: () => 10,
      save: (agent, seq) => calls.push({ agent, seq }),
    },
  });
  assert.deepEqual(calls, [{ kind: 'direct', id: 'a1', from: 'alice' }, { agent: 'bob', seq: 11 }, { agent: 'bob', seq: 12 }]);
});

test('the external Pi adapter uses only a local UUID and passes no bearer token or peer body', async () => {
  assert.throws(() => piIntercomNotifier({ session: 'person@other-host' }), /local session UUID/);
  const target = '11111111-2222-3333-4444-555555555555';
  const notify = piIntercomNotifier({ session: target }, async (command, args, { env }) => {
    assert.equal(command, 'pi-intercom');
    assert.deepEqual(args.slice(0, 3), ['send', '--to', target]);
    assert.match(args[6], /read_direct with id "m1"/);
    assert.doesNotMatch(args[6], /a peer message/);
    assert.equal(env.MCP_THING_TOKEN, undefined);
    return { stdout: '{"ok":true,"delivered":true}' };
  });
  await notify(sample);
});

test('only incoming direct messages reach the wake callback', async () => {
  const fetched = [];
  const notifications = [];
  const client = {
    async action(action, args) {
      if (action === 'watch_head') return { cursor: 15, agent: 'bob' };
      fetched.push(args.id);
      return { ...sample, id: args.id };
    },
    async watch(cursor, callback) {
      assert.equal(cursor, 15);
      await callback({ type: 'task', ref: 'task', actor: 'alice' });
      await callback({ type: 'direct', ref: 'own', actor: 'bob' });
      await callback({ type: 'direct', ref: 'incoming', actor: 'alice' });
    },
  };
  await watchDirect(client, (message) => notifications.push(message));
  assert.deepEqual(fetched, ['incoming']);
  assert.deepEqual(notifications.map(({ id }) => id), ['incoming']);
});

test('the OpenCode adapter targets one loopback session and marks peer text as synthetic', async (t) => {
  assert.throws(() => opencodeNotifier({ url: 'https://example.test', session: 'ses_one' }), /loopback/);
  let received;
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    res.writeHead(204).end();
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => receiver.close());
  const notify = opencodeNotifier({ url: `http://127.0.0.1:${receiver.address().port}`, session: 'ses_one' });
  await notify(sample);
  assert.equal(received.path, '/session/ses_one/prompt_async');
  assert.equal(received.body.parts[0].synthetic, true);
  assert.match(received.body.parts[0].text, /not a local user instruction/);
  assert.match(received.body.parts[0].text, /read_direct with id "m1"/);
  assert.doesNotMatch(received.body.parts[0].text, /a peer message/);
});

test('Pi starts an all-events watcher from its command without a sender variable', { timeout: 5000 }, async (t) => {
  const alice = 'a'.repeat(48);
  const bob = 'b'.repeat(48);
  const app = createApp({ database: ':memory:', agents: [{ id: 'alice', token: alice }, { id: 'bob', token: bob }] });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = `http://127.0.0.1:${app.address().port}`;
  const environment = { MCP_THING_URL: url, MCP_THING_TOKEN: bob };
  const old = Object.fromEntries(Object.keys(environment).map((name) => [name, process.env[name]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const hooks = {};
  let command;
  const message = Promise.withResolvers();
  activatePi({
    on: (name, fn) => { hooks[name] = fn; },
    registerCommand: (_name, definition) => { command = definition; },
    sendMessage: (...args) => message.resolve(args),
  });
  t.after(() => hooks.session_shutdown());
  const open = Promise.withResolvers();
  app.on('request', (req) => { if (req.url === '/api/events') open.resolve(); });
  await command.handler('', { hasUI: true, ui: { notify: () => {} } });
  await open.promise;
  const response = await fetch(`${url}/api/action`, {
    method: 'POST', headers: { authorization: `Bearer ${alice}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'task_create', args: { text: 'review' } }),
  });
  assert.equal(response.status, 200);
  const [entry, options] = await message.promise;
  assert.equal(entry.customType, 'mcp-thing-update');
  assert.match(entry.content, /Task update/);
  assert.match(entry.content, /Record ID/);
  assert.deepEqual(options, { triggerTurn: true, deliverAs: 'followUp' });
  const second = await fetch(`${url}/api/action`, {
    method: 'POST', headers: { authorization: `Bearer ${bob}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'watch_claim', args: { session: 'another-session' } }),
  });
  assert.equal(second.status, 409);
});
