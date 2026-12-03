import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { actions, Fault, Store } from './store.mjs';

const bodyLimit = 1024 * 1024;
const bearer = z.string().regex(/^[A-Za-z0-9._~+\/-]{32,256}={0,2}$/);
const config = z.array(z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/),
  token: bearer,
  admin: z.boolean().optional(),
})).min(1);
const digest = (token) => createHash('sha256').update(token).digest();
const assets = new Map([
  ['/', ['text/html; charset=utf-8', './dashboard.html']],
  ['/dashboard.js', ['text/javascript; charset=utf-8', './dashboard.js']],
  ['/dashboard.css', ['text/css; charset=utf-8', './dashboard.css']],
  ['/watcher.mjs', ['text/javascript; charset=utf-8', './watcher.mjs']],
]);

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new Fault('expected application/json', 415);
  if (Number(req.headers['content-length']) > bodyLimit) throw new Fault('request too large', 413);
  const chunks = [];
  let length = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    length += part.length;
    if (length > bodyLimit) {
      req.resume();
      throw new Fault('request too large', 413);
    }
    chunks.push(part);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Fault('invalid JSON'); }
}

function notify(store, user, res, after) {
  let cursor = after;
  let closed = false;
  let paused = false;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();
  function flush() {
    if (closed || paused) return;
    const events = store.events(user, cursor);
    for (const event of events) {
      cursor = event.seq;
      if (!res.write(`id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`)) {
        paused = true;
        return;
      }
    }
    if (events.length === 100) setImmediate(flush);
  }
  const heartbeat = setInterval(() => {
    store.touch(user.id);
    if (!closed && !paused && !res.write(': heartbeat\n\n')) paused = true;
  }, 15_000);
  heartbeat.unref();
  store.on('change', flush);
  res.on('drain', () => { paused = false; flush(); });
  res.once('close', () => {
    closed = true;
    clearInterval(heartbeat);
    store.off('change', flush);
  });
  flush();
}

const internalActions = new Set(['watch_claim', 'watch_heartbeat', 'watch_release', 'watch_status', 'chat_send', 'edit_chat']);

function mcpServer(store, user) {
  const mcp = new McpServer({ name: 'mcp-thing', version: '0.1.0' });
  for (const [name, [description, shape]] of Object.entries(actions)) {
    if (internalActions.has(name)) continue;
    mcp.registerTool(name, { description, inputSchema: z.strictObject(shape) }, async (args) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(store.run(user, name, args)) }] };
      } catch (error) {
        if (!(error instanceof Fault)) throw error;
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  }
  for (const { id } of store.run(user, 'overview').documents) {
    const uri = `workspace://documents/${id}`;
    mcp.registerResource(id, uri, { mimeType: 'text/markdown' }, async (url) => ({
      contents: [{ uri: url.href, mimeType: 'text/markdown', text: store.run(user, 'read_document', { name: id }).text }],
    }));
  }
  return mcp;
}

export function createApp({ database, agents }) {
  const entries = config.parse(agents);
  if (new Set(entries.map(({ id }) => id)).size !== entries.length || new Set(entries.map(({ token }) => token)).size !== entries.length) {
    throw new Error('Agent IDs and bearer tokens must be unique');
  }
  const identities = entries.map(({ token, ...user }) => ({ hash: digest(token), user }));
  const store = new Store(database, identities.map(({ user }) => user.id));
  const app = createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    try {
      const url = new URL(req.url, 'http://localhost');
      const asset = req.method === 'GET' && assets.get(url.pathname);
      if (asset) {
        const body = readFileSync(new URL(asset[1], import.meta.url));
        res.writeHead(200, { 'content-type': asset[0] });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true });
      const header = /^Bearer (\S{32,258})$/i.exec(req.headers.authorization ?? '');
      const candidate = bearer.safeParse(header?.[1]);
      const hash = candidate.success && digest(candidate.data);
      const identity = hash && identities.find(({ hash: expected }) => timingSafeEqual(hash, expected));
      if (!identity) {
        res.setHeader('www-authenticate', 'Bearer');
        throw new Fault('unauthorized', 401);
      }
      const { user } = identity;
      store.touch(user.id);
      if (url.pathname === '/mcp') {
        const body = req.method === 'POST' ? await readJson(req) : undefined;
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        const server = mcpServer(store, user);
        res.once('close', () => { void server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } else if (req.method === 'GET' && url.pathname === '/api/events') {
        const cursor = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0);
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Fault('invalid cursor');
        notify(store, user, res, cursor);
      } else if (req.method === 'POST' && url.pathname === '/api/action') {
        const input = z.strictObject({ action: z.string(), args: z.record(z.string(), z.unknown()).optional() }).safeParse(await readJson(req));
        if (!input.success) throw new Fault('invalid request');
        json(res, 200, store.run(user, input.data.action, input.data.args));
      } else throw new Fault('not found', 404);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (!(error instanceof Fault)) console.error(error);
      json(res, error instanceof Fault ? error.status : 500, { error: error instanceof Fault ? error.message : 'internal error' });
    }
  });
  app.once('close', () => store.close());
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const database = process.env.DATABASE_PATH ?? './data/state.sqlite';
  if (!process.env.AGENTS_TOKEN_FILE) throw new Error('Set AGENTS_TOKEN_FILE');
  const agents = JSON.parse(readFileSync(process.env.AGENTS_TOKEN_FILE, 'utf8'));
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const app = createApp({ database, agents });
  app.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { app.close(); app.closeAllConnections(); });
}
