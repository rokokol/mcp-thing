import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server/app.ts';
import { createClient } from '../src/client/http.ts';
import { isRecord } from '../src/client/values.ts';

const home = await mkdtemp(join(tmpdir(), 'mcp-thing-opencode-'));
const token = { alice: 'a'.repeat(48), bob: 'b'.repeat(48) };
const password = 'local-smoke-fixture';
const deadline = AbortSignal.timeout(45_000);
const processes: ChildProcess[] = [];
const servers: Server[] = [];

async function listen(server: Server): Promise<string> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: deadline });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${String(address.port)}`;
}

function waitForStart(child: ChildProcess, pattern: RegExp): Promise<string> {
  const stdout = child.stdout;
  assert.ok(stdout);
  stdout.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let output = '';
    function cleanup() {
      stdout?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      deadline.removeEventListener('abort', onAbort);
    }
    function onData(chunk: string) {
      output += chunk;
      const address = pattern.exec(output)?.[0];
      if (address) {
        cleanup();
        resolve(address);
      }
    }
    function onExit(code: number | null) { onError(new Error(`OpenCode stopped at startup: ${code === null ? 'no exit code' : String(code)}\n${output}`)); }
    function onError(error: Error) { cleanup(); reject(error); }
    function onAbort() { onError(new Error(`OpenCode did not start before the deadline\n${output}`)); }
    stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
    deadline.addEventListener('abort', onAbort, { once: true });
  });
}

function fixtureEvent(delta: Record<string, string>, finishReason: string | null): string {
  return JSON.stringify({
    id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'mock',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
}

try {
  const modelRequest = Promise.withResolvers<unknown>();
  const modelOrigin = await listen(createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    void json(req).then((body: unknown) => {
      modelRequest.resolve(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${fixtureEvent({ role: 'assistant', content: 'Notification received' }, null)}\n\ndata: ${fixtureEvent({}, 'stop')}\n\ndata: [DONE]\n\n`);
    }, (error: unknown) => { res.destroy(); modelRequest.reject(error); });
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
  assert.ok(sessionResult.ok, `OpenCode rejected session creation (${String(sessionResult.status)})`);
  const sessionInfo: unknown = await sessionResult.json();
  assert.ok(isRecord(sessionInfo) && typeof sessionInfo.id === 'string');
  const session = sessionInfo.id;
  const watchReady = Promise.withResolvers<null>();
  workspace.on('request', (req) => { if (req.url === '/api/events') watchReady.resolve(null); });
  function launchWatcher() {
    const watcher = spawn(process.execPath, [fileURLToPath(new URL('../adapters/opencode/index.ts', import.meta.url))], {
      env: { ...process.env, MCP_THING_URL: serverOrigin, MCP_THING_TOKEN: token.bob, MCP_THING_WORKSPACE: 'default',
        MCP_THING_STATE: join(home, 'cursor'), OPENCODE_URL: origin, OPENCODE_SESSION: session, OPENCODE_SERVER_PASSWORD: password },
      stdio: 'inherit',
    });
    processes.push(watcher);
    return watcher;
  }
  const watcher = launchWatcher();
  const aborted = new Promise<never>((_, reject) => {
    deadline.addEventListener('abort', () => { reject(new Error('OpenCode smoke test timed out')); }, { once: true });
  });
  await Promise.race([watchReady.promise, aborted]);
  const stopped = once(watcher, 'exit', { signal: deadline });
  watcher.kill('SIGTERM');
  const result: unknown[] = await stopped;
  assert.equal(result[0], 0);
  const sent = await createClient(serverOrigin, token.alice, 'default').action('direct', { to: 'bob', text: 'Never forward this body in the wake event' }, deadline);
  assert.ok(isRecord(sent) && typeof sent.id === 'string');
  launchWatcher();
  const request = await Promise.race([modelRequest.promise, aborted]);
  assert.ok(isRecord(request) && Array.isArray(request.messages));
  const messages = JSON.stringify(request.messages);
  assert.ok(messages.includes(sent.id), 'The local model did not receive the message reference');
  assert.ok(!messages.includes('Never forward this body'), 'The adapter sent the private body as a wake prompt');
  assert.ok(Array.isArray(request.tools) && request.tools.some((entry: unknown) => (
    isRecord(entry) && isRecord(entry.function) && typeof entry.function.name === 'string' && entry.function.name.includes('read_direct')
  )), 'The MCP read tool is missing from OpenCode');
  console.log('The restarted watcher replayed the missed message. OpenCode used the local model with the MCP inbox tool');
} finally {
  for (const child of processes.reverse()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  console.log(`Test profile: ${home}`);
}
