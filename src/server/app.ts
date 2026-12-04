import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { z } from 'zod';
import { defaultMaxFileSize, Fault, maxFileBase64 } from '../domain/actions.ts';
import { Store } from '../domain/workspace.ts';
import { createAuth, validateWorkspaces, workspaceId, type AgentAccess } from './auth.ts';
import { databaseFor } from './database.ts';
import { notify } from './events.ts';
import { json, readJson, respondError } from './http.ts';
import { McpManager } from './mcp.ts';

const assets = new Map<string, readonly [type: string, file: string]>([
  ['/', ['text/html; charset=utf-8', 'index.html']],
  ['/dashboard.js', ['text/javascript; charset=utf-8', 'dashboard.js']],
  ['/dashboard.css', ['text/css; charset=utf-8', 'style.css']],
  ['/favicon.svg', ['image/svg+xml; charset=utf-8', 'favicon.svg']],
] as const);

const actionInput = z.strictObject({ action: z.string(), args: z.record(z.string(), z.unknown()).optional() });

export interface AppConfig {
  database: string;
  agents: unknown;
  workspaces?: readonly string[];
  workspaceFileLimits?: Readonly<Record<string, number>>;
  assetRoot?: string;
  sessionTtl?: number;
}

function requestedWorkspace(req: IncomingMessage): string {
  const value = req.headers['x-mcp-thing-workspace'];
  const workspace = Array.isArray(value) ? value[0] : value;
  const parsed = workspaceId.safeParse(workspace);
  if (!parsed.success) throw new Fault('x-mcp-thing-workspace header is required', 400);
  return parsed.data;
}

export function createApp({
  database,
  agents,
  workspaces = ['default'],
  workspaceFileLimits = {},
  assetRoot = resolve(import.meta.dirname, '../../dist/dashboard'),
  sessionTtl,
}: AppConfig): Server {
  const ids = validateWorkspaces(workspaces);
  const fileLimits = new Map(ids.map((workspace) => [workspace, workspaceFileLimits[workspace] ?? defaultMaxFileSize]));
  for (const [workspace, maxFileSize] of Object.entries(workspaceFileLimits)) {
    if (!ids.includes(workspace)) throw new Error(`File limit refers to unknown workspace ${workspace}`);
    if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) throw new Error(`File limit for ${workspace} must be a positive safe integer`);
  }
  const maxFileSize = Math.max(...fileLimits.values());
  const maxRequestBodySize = maxFileBase64(maxFileSize) + 1024;
  const { identities, requireUser } = createAuth(agents, ids);
  const primary = ids[0];
  if (!primary) throw new Error('At least one workspace is required');
  const stores = new Map(ids.map((workspace) => {
    const members = identities.filter(({ access }) => access.workspaces.includes(workspace)).map(({ access }) => access.user.id);
    return [workspace, new Store(databaseFor(database, workspace, primary), members, { maxFileSize: fileLimits.get(workspace) ?? defaultMaxFileSize })];
  }));
  const mcp = new McpManager(stores, { ...(sessionTtl === undefined ? {} : { sessionTtl }), maxFileSize });

  function scope(access: AgentAccess, req: IncomingMessage) {
    const workspace = requestedWorkspace(req);
    if (!access.workspaces.includes(workspace)) throw new Fault('workspace is not allowed for this token', 403);
    const store = stores.get(workspace);
    if (!store) throw new Fault('unknown workspace', 404);
    return { workspace, store };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const url = new URL(req.url ?? '/', 'http://localhost');
    const asset = req.method === 'GET' && assets.get(url.pathname);
    if (asset) {
      const [type, file] = asset;
      const body = await readFile(resolve(assetRoot, file));
      res.writeHead(200, { 'content-type': type });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      json(res, 200, { ok: true });
      return;
    }
    const access = requireUser(req, res);
    if (url.pathname === '/mcp') {
      const body = req.method === 'POST' ? await readJson(req, maxRequestBodySize) : undefined;
      await mcp.handle(access, req, res, body);
      return;
    }
    if (url.pathname === '/api/workspaces' && req.method === 'GET') {
      json(res, 200, { agent: access.user.id, workspaces: access.workspaces });
      return;
    }
    const { store } = scope(access, req);
    store.touch(access.user.id);
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const cursor = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0);
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Fault('invalid cursor');
      notify(store, access.user, res, cursor);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/action') {
      const input = actionInput.safeParse(await readJson(req, maxRequestBodySize));
      if (!input.success) throw new Fault('invalid request');
      json(res, 200, store.run(access.user, input.data.action, input.data.args));
      return;
    }
    throw new Fault('not found', 404);
  }

  const app = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => { respondError(res, error); });
  });
  app.once('close', () => {
    mcp.close();
    for (const store of stores.values()) store.close();
  });
  return app;
}
