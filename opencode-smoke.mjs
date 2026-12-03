import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './server.mjs';
import { createClient } from './watcher.mjs';

const home = await mkdtemp(join(tmpdir(), 'mcp-thing-opencode-'));
const token = { alice: 'a'.repeat(48), bob: 'b'.repeat(48) };
const password = 'local-smoke-fixture';
const deadline = AbortSignal.timeout(45_000);
const processes = [];
const servers = [];

async function listen(server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: deadline });
  return `http://127.0.0.1:${server.address().port}`;
}

function waitForStart(child, pattern) {
  return new Promise((resolve, reject) => {
    let output = '';
    function finish(fn, value) {
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      deadline.removeEventListener('abort', onAbort);
      fn(value);
    }
    function onData(chunk) {
      output += chunk;
      const found = output.match(pattern);
      if (found) finish(resolve, found[0]);
    }
    function onExit(code) { finish(reject, new Error(`OpenCode stopped at startup: ${code}\n${output}`)); }
    function onError(error) { finish(reject, error); }
    function onAbort() { finish(reject, new Error(`OpenCode did not start before the deadline\n${output}`)); }
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
    deadline.addEventListener('abort', onAbort, { once: true });
  });
}

try {
  const modelRequest = Promise.withResolvers();
  const modelOrigin = await listen(createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    modelRequest.resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const event = (delta, finish_reason) => JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'mock',
      choices: [{ index: 0, delta, finish_reason }],
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${event({ role: 'assistant', content: 'Notification received' }, null)}\n\ndata: ${event({}, 'stop')}\n\ndata: [DONE]\n\n`);
  }));
  const workspace = createApp({ database: ':memory:', agents: Object.entries(token).map(([id, value]) => ({ id, token: value })) });
  const serverOrigin = await listen(workspace);
  const config = {
    enabled_providers: ['fixture'], model: 'fixture/mock', autoupdate: false,
    provider: { fixture: { npm: '@ai-sdk/openai-compatible', name: 'Local fixture', options: { baseURL: `${modelOrigin}/v1`, apiKey: 'fixture' }, models: { mock: { name: 'Mock' } } } },
    mcp: { workspace: { type: 'remote', url: `${serverOrigin}/mcp`, oauth: false, headers: { Authorization: `Bearer ${token.bob}` } } },
  };
  const opencode = spawn(process.env.OPENCODE_BIN ?? 'opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0', '--pure'], {
    cwd: home,
    env: {
      PATH: process.env.PATH, HOME: home, TERM: 'dumb',
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  processes.push(opencode);
  const origin = await waitForStart(opencode, /http:\/\/127\.0\.0\.1:\d+/);
  opencode.stdout.resume();
  const sessionResult = await fetch(`${origin}/session`, {
    method: 'POST', signal: deadline, body: JSON.stringify({ title: 'MCP Thing smoke test' }),
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' },
  });
  assert.ok(sessionResult.ok, `OpenCode rejected session creation (${sessionResult.status})`);
  const { id: session } = await sessionResult.json();
  const watchReady = Promise.withResolvers();
  workspace.on('request', (req) => { if (req.url === '/api/events') watchReady.resolve(); });
  function launchWatcher() {
    const watcher = spawn(process.execPath, [new URL('./opencode-wake.mjs', import.meta.url).pathname], {
      env: { ...process.env, MCP_THING_URL: serverOrigin, MCP_THING_TOKEN: token.bob, MCP_THING_WAKE_FROM: 'alice',
        MCP_THING_STATE: join(home, 'cursor'), OPENCODE_URL: origin, OPENCODE_SESSION: session, OPENCODE_SERVER_PASSWORD: password },
      stdio: 'inherit',
    });
    processes.push(watcher);
    return watcher;
  }
  const watcher = launchWatcher();
  const aborted = new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('OpenCode smoke test timed out')), { once: true }));
  await Promise.race([watchReady.promise, aborted]);
  const stopped = once(watcher, 'exit', { signal: deadline });
  watcher.kill('SIGTERM');
  assert.equal((await stopped)[0], 0);
  const sent = await createClient(serverOrigin, token.alice).action('direct', { to: 'bob', text: 'Never forward this body in the wake event' }, deadline);
  launchWatcher();
  const request = await Promise.race([modelRequest.promise, aborted]);
  const messages = JSON.stringify(request.messages);
  assert.ok(messages.includes(sent.id), 'the local model did not receive the message reference');
  assert.ok(!messages.includes('Never forward this body'), 'the adapter sent the private body as a wake prompt');
  assert.ok(request.tools?.some(({ function: tool }) => tool?.name?.includes('read_direct')), 'the MCP read tool is missing from OpenCode');
  console.log('The restarted watcher replayed the missed message; OpenCode started a loopback model turn with the MCP inbox tool');
} finally {
  for (const child of processes.reverse()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  console.log(`Test profile: ${home}`);
}
