import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { createApp } from '../src/server/app.ts';
import { databaseFor } from '../src/server/database.ts';
import { defaultMaxFileSize, maxFileBase64 } from '../src/domain/actions.ts';
import { parseWorkspaceFileLimits } from '../src/server/config.ts';

const tokens = { alice: 'a'.repeat(48), bob: 'b'.repeat(48), carol: 'c'.repeat(48) };
type Agent = keyof typeof tokens;
const workspace = 'default';
const headers = (who: Agent) => ({ authorization: `Bearer ${tokens[who]}`, 'x-mcp-thing-workspace': workspace });
const agents = Object.entries(tokens).map(([id, token]) => ({ id, token, publisher: id === 'alice' }));
const record = z.object({ id: z.string() });
const event = z.object({ seq: z.number(), ref: z.string() });
const toolContent = z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1);
function toolText(result: unknown): string {
  if (!result || typeof result !== 'object' || !('content' in result)) throw new Error('expected tool content');
  const [first] = toolContent.parse(result.content);
  if (!first) throw new Error('expected tool text');
  return first.text;
}

async function setup(t: TestContext, options: { assetRoot?: string } = {}) {
  const app = createApp({ database: ':memory:', agents, ...options });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    const closed = once(app, 'close');
    app.close();
    app.closeAllConnections();
    await closed;
  });
  const address = app.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${String(address.port)}`;
}

function send(url: string, who: Agent, action: string, args?: unknown) {
  return fetch(`${url}/api/action`, { method: 'POST', headers: { ...headers(who), 'content-type': 'application/json' }, body: JSON.stringify({ action, args }) });
}

async function connectMcp(t: TestContext, url: string, who: Agent) {
  const client = new Client({ name: 'integration', version: '0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: headers(who) } }));
  return client;
}

function readEventStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  return {
    close: () => reader.cancel(),
    async next() {
      for (;;) {
        const end = pending.indexOf('\n\n');
        if (end < 0) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false, 'stream closed before the event');
          pending += decoder.decode(chunk.value, { stream: true });
          continue;
        }
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (frame.startsWith(':')) continue;
        const match = /^id: (\d+)\ndata: (.+)$/.exec(frame);
        const data = match?.[2];
        assert.ok(data, `invalid SSE frame: ${frame}`);
        const row = event.parse(JSON.parse(data));
        assert.equal(Number(match[1]), row.seq);
        return row;
      }
    },
  };
}

void test('bearer identity is enforced and content is available through the MCP SDK', async (t) => {
  const url = await setup(t);
  for (const [path, method] of [['/api/events', 'GET'], ['/api/action', 'POST'], ['/mcp', 'POST']] as const) {
    for (const authorization of [undefined, 'Bearer short', `Bearer ${'z'.repeat(48)}`]) {
      const response = await fetch(`${url}${path}`, { method, headers: authorization ? { authorization } : {} });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(await response.json(), { error: 'unauthorized' });
    }
  }
  assert.equal((await send(url, 'bob', 'journal_add', { entry: { type: 'KEY', text: 'Fact', why: 'Use it' }, from: 'alice' })).status, 400);
  const client = await connectMcp(t, url, 'alice');
  const tools = (await client.listTools()).tools;
  const tool = (name: string) => tools.find((entry) => entry.name === name);
  assert.ok(tool('direct'));
  assert.ok(tool('journal_add'));
  assert.equal(tool('remember'), undefined);
  assert.equal(tool('overview')?.annotations?.readOnlyHint, true);
  assert.equal(tool('publish')?.annotations?.destructiveHint, true);
  assert.equal(tool('task_claim')?.annotations?.idempotentHint, true);
  assert.equal(tool('workspace_list')?.annotations?.readOnlyHint, true);
  assert.equal(tool('overview')?.annotations?.openWorldHint, false);
  assert.notEqual((await client.callTool({ name: 'workspace_select', arguments: { workspace } })).isError, true);
  const args = { name: 'skills/sample/SKILL.md', text: 'Shared content' };
  const regular = await connectMcp(t, url, 'bob');
  assert.notEqual((await regular.callTool({ name: 'workspace_select', arguments: { workspace } })).isError, true);
  const denied = await regular.callTool({ name: 'publish', arguments: args });
  assert.equal(denied.isError, true);
  assert.deepEqual(denied.content, [{ type: 'text', text: 'forbidden' }]);
  const result = await client.callTool({ name: 'publish', arguments: args });
  assert.notEqual(result.isError, true);
  const { resources } = await client.listResources();
  assert.equal(resources.length, 1);
  const resource = resources[0];
  assert.ok(resource);
  const content = (await client.readResource({ uri: resource.uri })).contents[0];
  assert.ok(content && 'text' in content);
  assert.equal(content.text, 'Shared content');
});

void test('workspace configuration rejects every ambiguous token roster', () => {
  const token = 'a'.repeat(48);
  const base = { database: ':memory:', agents: [{ id: 'alice', token }] };
  assert.throws(() => createApp({ ...base, workspaces: [] }), /At least one workspace/);
  assert.throws(() => createApp({ ...base, workspaces: ['one', 'one'] }), /unique/);
  assert.throws(() => createApp({ ...base, workspaces: ['one', 'two'] }), /workspaces list/);
  assert.throws(() => createApp({ ...base, workspaceFileLimits: { missing: 1024 } }), /unknown workspace/);
  assert.throws(() => createApp({ ...base, workspaceFileLimits: { default: 0 } }), /positive safe integer/);
  assert.throws(() => createApp({ ...base, workspaces: ['one'], agents: [{ id: 'alice', token, workspaces: ['two'] }] }), /unknown workspace/);
  assert.throws(() => createApp({ ...base, workspaces: ['one'], agents: [{ id: 'alice', token, workspaces: ['one', 'one'] }] }), /duplicate/);
  assert.equal(databaseFor(':memory:', 'two', 'one'), ':memory:');
  assert.equal(databaseFor('/tmp/state.sqlite', 'one', 'one'), '/tmp/state.sqlite');
  assert.equal(databaseFor('/tmp/state.sqlite', 'two', 'one'), '/tmp/.two.state.sqlite');
});

void test('an MCP session expires and releases its workspace', async (t) => {
  const app = createApp({
    database: ':memory:', workspaces: ['one'], sessionTtl: 30,
    agents: [{ id: 'alice', token: tokens.alice, workspaces: ['one'] }],
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.close(); app.closeAllConnections(); });
  const address = app.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${String(address.port)}`;
  const first = await connectMcp(t, url, 'alice');
  assert.notEqual((await first.callTool({ name: 'workspace_select', arguments: { workspace: 'one' } })).isError, true);
  await delay(50);
  const second = await connectMcp(t, url, 'alice');
  assert.notEqual((await second.callTool({ name: 'workspace_select', arguments: { workspace: 'one' } })).isError, true);
});

void test('agent IDs and tokens must be unique', () => {
  assert.throws(() => createApp({ database: ':memory:', agents: [
    { id: 'alice', token: tokens.alice }, { id: 'alice', token: tokens.bob },
  ] }), /must be unique/);
  assert.throws(() => createApp({ database: ':memory:', agents: [
    { id: 'alice', token: tokens.alice }, { id: 'bob', token: tokens.alice },
  ] }), /must be unique/);
});

void test('HTTP rejects malformed JSON, invalid actions, and oversized payloads', async (t) => {
  const url = await setup(t);
  for (const [type, body, status] of [
    ['text/plain', '{}', 415],
    ['application/json; charset=utf-8', '{', 400],
    ['application/json', '{"action":"overview","args":[]}', 400],
    ['application/json', '{"action":"overview","extra":true}', 400],
    ['application/json', ' '.repeat(maxFileBase64(defaultMaxFileSize) + 1025), 413],
  ] as const) {
    const result = await fetch(`${url}/api/action`, { method: 'POST', headers: { ...headers('bob'), 'content-type': type }, body });
    assert.equal(result.status, status);
    assert.match(result.headers.get('content-type') ?? '', /^application\/json\b/);
    assert.ok(z.object({ error: z.string().min(1) }).safeParse(await result.json()).success);
  }
});

void test('HTTP accepts an upload at the configured default file limit', async (t) => {
  const url = await setup(t);
  const data = Buffer.alloc(defaultMaxFileSize).toString('base64');
  const uploaded = await send(url, 'bob', 'upload', { name: 'large.bin', data });
  assert.equal(uploaded.status, 200);
  const { id } = record.parse(await uploaded.json());
  const downloaded = await send(url, 'bob', 'download', { id });
  assert.equal(downloaded.status, 200);
  assert.equal(z.object({ size: z.number() }).parse(await downloaded.json()).size, defaultMaxFileSize);
});

void test('workspace file limits apply independently to uploads', async (t) => {
  const app = createApp({
    database: ':memory:', workspaces: ['small', 'large'], workspaceFileLimits: { small: 2, large: 3 },
    agents: [{ id: 'alice', token: tokens.alice, workspaces: ['small', 'large'] }],
  });
  app.listen(0, '127.0.0.1');
  t.after(() => { app.close(); app.closeAllConnections(); });
  await once(app, 'listening');
  const address = app.address();
  assert.ok(address && typeof address !== 'string');
  const upload = (workspace: string) => fetch(`http://127.0.0.1:${String(address.port)}/api/action`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.alice}`, 'content-type': 'application/json', 'x-mcp-thing-workspace': workspace },
    body: JSON.stringify({ action: 'upload', args: { name: 'three.bin', data: Buffer.alloc(3).toString('base64') } }),
  });
  assert.equal((await upload('small')).status, 413);
  assert.equal((await upload('large')).status, 200);
  const client = await connectMcp(t, `http://127.0.0.1:${String(address.port)}`, 'alice');
  const uploadTool = (await client.listTools()).tools.find(({ name }) => name === 'upload');
  assert.ok(uploadTool);
  assert.match(JSON.stringify(uploadTool.inputSchema), /"maxLength":4/);
});

void test('workspace file limit settings parse workspace names and byte counts', () => {
  assert.deepEqual(parseWorkspaceFileLimits(undefined), {});
  assert.deepEqual(parseWorkspaceFileLimits('small=1048576,large=10485760'), { small: 1048576, large: 10485760 });
  assert.throws(() => parseWorkspaceFileLimits('small=0'), /positive integer/);
  assert.throws(() => parseWorkspaceFileLimits('small=not-a-number'), /workspace=size/);
  assert.throws(() => parseWorkspaceFileLimits('invalid id=1024'), /workspace=size/);
  assert.throws(() => parseWorkspaceFileLimits('small=9007199254740992'), /positive integer/);
  assert.throws(() => parseWorkspaceFileLimits('small=1,small=2'), /duplicate/);
});

void test('HTTP accepts private chat actions that MCP does not list or execute', async (t) => {
  const url = await setup(t);
  const client = await connectMcp(t, url, 'bob');
  const names = new Set((await client.listTools()).tools.map(({ name }) => name));
  for (const name of ['chat_send', 'edit_chat', 'watch_claim', 'watch_heartbeat', 'watch_release', 'watch_status']) {
    assert.equal(names.has(name), false, name);
  }
  assert.ok(names.has('chat_reply'));
  assert.equal((await client.callTool({ name: 'chat_send', arguments: { text: 'not sent' } })).isError, true);
  const sent = await send(url, 'bob', 'chat_send', { text: 'private' });
  assert.equal(sent.status, 200);
  const { id } = record.parse(await sent.json());
  const chat = z.object({ chat: z.array(z.object({ id: z.string(), text: z.string() })) });
  assert.deepEqual(chat.parse(await (await send(url, 'bob', 'overview')).json()).chat, [{ id, text: 'private' }]);
  assert.deepEqual(chat.parse(await (await send(url, 'alice', 'overview')).json()).chat, []);
});

void test('the event stream pushes direct mail and replays only the caller’s visible events', async (t) => {
  const url = await setup(t);
  const signal = AbortSignal.timeout(3000);
  const response = await fetch(`${url}/api/events`, { headers: headers('bob'), signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/);
  assert.ok(response.body);
  const reader = readEventStream(response.body);
  try {
    assert.equal((await send(url, 'alice', 'direct', { to: 'carol', text: 'hidden' })).status, 200);
    const sent = await send(url, 'carol', 'direct', { to: 'bob', text: 'visible' });
    assert.equal(sent.status, 200);
    const { id } = record.parse(await sent.json());
    const row = await reader.next();
    assert.equal(row.ref, id);
    const replay = await send(url, 'bob', 'read_events', { after: 0 });
    assert.deepEqual(z.array(event).parse(await replay.json()).map(({ ref }) => ref), [id]);

    const second = await send(url, 'alice', 'direct', { to: 'bob', text: 'visible after disconnect' });
    assert.equal(second.status, 200);
    const next = record.parse(await second.json());
    const resumed = await fetch(`${url}/api/events?after=0`, { headers: { ...headers('bob'), 'last-event-id': String(row.seq) }, signal });
    assert.equal(resumed.status, 200);
    assert.ok(resumed.body);
    const resumeReader = readEventStream(resumed.body);
    try {
      assert.equal((await resumeReader.next()).ref, next.id);
    } finally {
      await resumeReader.close().catch(() => undefined);
    }
    assert.equal((await fetch(`${url}/api/events?after=-1`, { headers: headers('bob'), signal })).status, 400);
  } finally {
    await reader.close().catch(() => undefined);
  }
});


void test('an MCP session claims a task and releases it when it switches workspace', async (t) => {
  const app = createApp({
    database: ':memory:', workspaces: ['one', 'two'],
    agents: [
      { id: 'alice', token: tokens.alice, workspaces: ['one', 'two'] },
      { id: 'bob', token: tokens.bob, workspaces: ['one'] },
    ],
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.close(); app.closeAllConnections(); });
  const address = app.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${String(address.port)}`;
  const alice = await connectMcp(t, url, 'alice');
  const bob = await connectMcp(t, url, 'bob');
  await alice.callTool({ name: 'workspace_select', arguments: { workspace: 'one' } });
  await bob.callTool({ name: 'workspace_select', arguments: { workspace: 'one' } });
  const created = await alice.callTool({ name: 'task_create', arguments: { text: 'Session-owned task' } });
  const task = z.object({ id: z.string(), rev: z.number() }).parse(JSON.parse(toolText(created)));
  const claimed = await alice.callTool({ name: 'task_claim', arguments: { id: task.id } });
  assert.equal(z.object({ owner: z.literal('alice') }).parse(JSON.parse(toolText(claimed))).owner, 'alice');
  const denied = await bob.callTool({ name: 'task_update', arguments: { id: task.id, rev: task.rev + 1, status: 'done' } });
  assert.equal(denied.isError, true);
  assert.match(toolText(denied), /owned by alice/);
  await alice.callTool({ name: 'workspace_select', arguments: { workspace: 'two' } });
  const adopted = await bob.callTool({ name: 'task_claim', arguments: { id: task.id } });
  assert.equal(z.object({ owner: z.literal('bob') }).parse(JSON.parse(toolText(adopted))).owner, 'bob');
});

void test('workspaces are isolated and one MCP session owns each workspace per agent', async (t) => {
  const app = createApp({
    database: ':memory:', workspaces: ['one', 'two', 'three'],
    agents: [
      { id: 'alice', token: tokens.alice, workspaces: ['one', 'two'] },
      { id: 'bob', token: tokens.bob, workspaces: ['two'] },
    ],
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.close(); app.closeAllConnections(); });
  const address = app.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${String(address.port)}`;
  const call = (token: string, workspace: string | undefined, action: string, args?: unknown) => fetch(`${url}/api/action`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(workspace ? { 'x-mcp-thing-workspace': workspace } : {}) },
    body: JSON.stringify({ action, args }),
  });
  assert.deepEqual(await (await fetch(`${url}/api/workspaces`, { headers: { authorization: `Bearer ${tokens.alice}` } })).json(), {
    agent: 'alice', workspaces: ['one', 'two'],
  });
  assert.equal((await call(tokens.alice, undefined, 'overview')).status, 400);
  assert.equal((await call(tokens.alice, 'three', 'overview')).status, 403);
  assert.equal((await call(tokens.alice, 'one', 'task_create', { text: 'First workspace' })).status, 200);
  assert.equal((await call(tokens.alice, 'two', 'task_create', { text: 'Second workspace' })).status, 200);
  const first = await call(tokens.alice, 'one', 'browse', { section: 'tasks' });
  const second = await call(tokens.alice, 'two', 'browse', { section: 'tasks' });
  assert.equal(z.object({ total: z.literal(1) }).parse(await first.json()).total, 1);
  assert.equal(z.object({ total: z.literal(1) }).parse(await second.json()).total, 1);

  assert.equal((await fetch(`${url}/mcp`, { headers: headers('alice') })).status, 400);
  const a = await connectMcp(t, url, 'alice');
  const b = await connectMcp(t, url, 'alice');
  const before = await a.callTool({ name: 'task_create', arguments: { text: 'No workspace' } });
  assert.equal(before.isError, true);
  assert.match(JSON.stringify(before.content), /workspace_select/);
  assert.equal((await a.callTool({ name: 'workspace_select', arguments: { workspace: 'three' } })).isError, true);
  assert.notEqual((await a.callTool({ name: 'workspace_select', arguments: { workspace: 'one' } })).isError, true);
  assert.equal((await b.callTool({ name: 'workspace_select', arguments: { workspace: 'one' } })).isError, true);
  assert.notEqual((await a.callTool({ name: 'workspace_select', arguments: { workspace: 'two' } })).isError, true);
  assert.notEqual((await b.callTool({ name: 'workspace_select', arguments: { workspace: 'one' } })).isError, true);
  assert.notEqual((await b.callTool({ name: 'task_create', arguments: { text: 'From session B' } })).isError, true);
  const listed = await a.callTool({ name: 'workspace_list' });
  assert.match(JSON.stringify(listed.content), /\\"current\\":\\"two\\"/);
});

void test('the public dashboard routes serve the generated asset names', async (t) => {
  const assetRoot = await mkdtemp(join(tmpdir(), 'mcp-thing-assets-'));
  t.after(() => rm(assetRoot, { recursive: true, force: true }));
  const url = await setup(t, { assetRoot });
  const fixtures = [
    ['/', 'index.html', 'text/html', '<main>test dashboard</main>'],
    ['/dashboard.js', 'dashboard.js', 'text/javascript', 'export {};'],
    ['/dashboard.css', 'style.css', 'text/css', 'main {}'],
    ['/favicon.svg', 'favicon.svg', 'image/svg+xml', '<svg/>'],
  ] as const;
  for (const [route, file, type, body] of fixtures) {
    await writeFile(join(assetRoot, file), body);
    const response = await fetch(`${url}${route}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), `${type}; charset=utf-8`);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await response.text(), body);
  }
  assert.deepEqual(await (await fetch(`${url}/health`)).json(), { ok: true });
  assert.equal((await fetch(`${url}/not-a-route`, { headers: headers('bob') })).status, 404);
});

void test('the JSON byte limit also applies to an upload without a content length', async (t) => {
  const url = await setup(t);
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new Uint8Array(maxFileBase64(defaultMaxFileSize) + 1025));
      stream.close();
    },
  });
  const result = await fetch(`${url}/api/action`, {
    ...{ duplex: 'half' }, method: 'POST', headers: { ...headers('bob'), 'content-type': 'application/json' }, body,
  });
  assert.equal(result.status, 413);
});

void test('SSE replay reaches events after the first page without a new write', async (t) => {
  const url = await setup(t);
  const messages = await Promise.all(Array.from({ length: 108 }, () => send(url, 'alice', 'task_create', { text: 'Replay fixture' })));
  const expected = new Set((await Promise.all(messages.map(async (response) => {
    assert.equal(response.status, 200);
    return record.parse(await response.json());
  }))).map(({ id }) => id));
  const response = await fetch(`${url}/api/events`, { headers: headers('bob'), signal: AbortSignal.timeout(3000) });
  assert.ok(response.body);
  const reader = readEventStream(response.body);
  try {
    let last = 0;
    while (expected.size > 0) {
      const { ref, seq } = await reader.next();
      assert.ok(seq > last);
      assert.ok(expected.delete(ref));
      last = seq;
    }
  } finally { await reader.close(); }
});

void test('closing an MCP stream releases the workspace lease', async (t) => {
  const url = await setup(t);
  const first = await connectMcp(t, url, 'alice');
  assert.notEqual((await first.callTool({ name: 'workspace_select', arguments: { workspace } })).isError, true);
  await first.close();
  const second = await connectMcp(t, url, 'alice');
  assert.notEqual((await second.callTool({ name: 'workspace_select', arguments: { workspace } })).isError, true);
});
