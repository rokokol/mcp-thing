import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { actions, defaultMaxFileSize, Fault, maxFileBase64, type User } from '../domain/actions.ts';
import type { Store } from '../domain/workspace.ts';
import type { AgentAccess } from './auth.ts';

const version = readFileSync(new URL('../../VERSION', import.meta.url), 'utf8').trim();
const internalActions = new Set(['watch_claim', 'watch_heartbeat', 'watch_release', 'watch_status', 'chat_send']);

interface ToolHint {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const destructive = { ...write, destructiveHint: true } as const;
const toolHints: Record<string, ToolHint> = {
  overview: readOnly, browse: readOnly, read_document: readOnly, read_task: readOnly, read_direct: readOnly, read_journal: readOnly,
  download: readOnly, agents: readOnly, watch_list: readOnly, watch_status: readOnly,
  watch_head: readOnly, read_events: readOnly, workspace_list: readOnly,
  workspace_select: { ...write, idempotentHint: true },
  task_claim: { ...write, idempotentHint: true },
  task_update: destructive, publish: destructive,
};

const sessionTtlMs = 30 * 60_000;

interface Session {
  id: string;
  access: AgentAccess;
  workspace: string | null;
  expires: number;
  transport?: StreamableHTTPServerTransport;
  server?: McpServer;
  closed?: boolean;
}

interface Lease { session: string; expires: number }

export interface McpOptions { sessionTtl?: number; maxFileSize?: number }
type Stores = ReadonlyMap<string, Store>;

export class McpManager {
  readonly #stores: Stores;
  readonly #sessions = new Map<string, Session>();
  readonly #leases = new Map<string, Lease>();
  readonly #ttl: number;
  readonly #maxFileSize: number;
  readonly #timer: NodeJS.Timeout;

  constructor(stores: Stores, { sessionTtl = sessionTtlMs, maxFileSize = defaultMaxFileSize }: McpOptions = {}) {
    this.#stores = stores;
    this.#ttl = sessionTtl;
    this.#maxFileSize = maxFileSize;
    this.#timer = setInterval(() => { this.expire(); }, Math.min(60_000, sessionTtl));
    this.#timer.unref();
  }

  close(): void {
    clearInterval(this.#timer);
    for (const session of this.#sessions.values()) this.#remove(session);
  }

  #remove(session: Session): void {
    if (session.closed) return;
    session.closed = true;
    this.#sessions.delete(session.id);
    for (const [key, lease] of this.#leases) if (lease.session === session.id) this.#leases.delete(key);
    this.#store(session)?.releaseSession(session.id);
    void session.server?.close().catch(() => undefined);
  }

  expire(): void {
    const now = Date.now();
    for (const session of [...this.#sessions.values()]) if (session.expires <= now) this.#remove(session);
    for (const [key, lease] of this.#leases) if (lease.expires <= now) this.#leases.delete(key);
  }

  #store(session: Session): Store | undefined {
    return session.workspace ? this.#stores.get(session.workspace) : undefined;
  }

  #select(session: Session, workspace: string) {
    if (!session.access.workspaces.includes(workspace)) throw new Fault('unknown workspace', 404);
    const now = Date.now();
    const key = `${workspace}\0${session.access.user.id}`;
    const current = this.#leases.get(key);
    if (current && current.expires > now && current.session !== session.id) {
      throw new Fault('workspace is already open in another session', 409);
    }
    if (current && current.expires <= now && current.session !== session.id) {
      const stale = this.#sessions.get(current.session);
      if (stale) this.#remove(stale);
    }
    const target = { session: session.id, expires: now + this.#ttl };
    this.#leases.set(key, target);
    const previous = session.workspace;
    if (previous && previous !== workspace) this.#stores.get(previous)?.releaseSession(session.id);
    session.workspace = workspace;
    session.expires = now + this.#ttl;
    if (previous && previous !== workspace) {
      const old = `${previous}\0${session.access.user.id}`;
      if (this.#leases.get(old)?.session === session.id) this.#leases.delete(old);
    }
    return { agent: session.access.user.id, workspace };
  }

  #createServer(session: Session): McpServer {
    const server = new McpServer({ name: 'mcp-thing', version });
    server.registerTool('workspace_list', {
      description: 'List the workspaces that this token can open and show the current one',
      annotations: toolHints.workspace_list ?? readOnly,
    }, () => this.#list(session));
    server.registerTool('workspace_select', {
      description: 'Open a workspace in this session. A workspace can have only one active session per agent',
      inputSchema: { workspace: z.string().min(1).max(64) },
      annotations: toolHints.workspace_select ?? write,
    }, ({ workspace }) => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify(this.#select(session, workspace)) }] };
      } catch (error) {
        return this.#fault(error);
      }
    });
    for (const [name, [description, shape]] of Object.entries(actions)) {
      if (internalActions.has(name)) continue;
      const inputShape = name === 'upload' ? { ...shape, data: z.base64().max(maxFileBase64(this.#maxFileSize)) } : shape;
      server.registerTool(name, { description, inputSchema: z.strictObject(inputShape), annotations: toolHints[name] ?? write }, (args) => {
        const store = this.#store(session);
        if (!store) return { isError: true, content: [{ type: 'text', text: 'Call workspace_select before this tool' }] };
        try {
          return { content: [{ type: 'text' as const, text: JSON.stringify(store.run(session.access.user, name, args, { session: session.id })) }] };
        } catch (error) {
          return this.#fault(error);
        }
      });
    }
    const documents = new ResourceTemplate('workspace://documents/{+id}', {
      list: () => {
        const store = this.#store(session);
        const user: User = session.access.user;
        return { resources: store ? store.listDocuments(user).map(({ id }) => ({
          name: id, uri: `workspace://documents/${id}`, mimeType: 'text/markdown',
        })) : [] };
      },
    });
    server.registerResource('workspace-document', documents, { mimeType: 'text/markdown' }, (url, variables) => {
      const store = this.#store(session);
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (!store || !id) throw new Error('workspace_select must select a workspace first');
      return { contents: [{ uri: url.href, mimeType: 'text/markdown', text: store.run(session.access.user, 'read_document', { name: id }).text }] };
    });
    return server;
  }

  #list(session: Session) {
    return { content: [{ type: 'text' as const, text: JSON.stringify({
      agent: session.access.user.id, current: session.workspace, workspaces: session.access.workspaces,
    }) }] };
  }

  #fault(error: unknown) {
    if (!(error instanceof Fault)) throw error;
    return { isError: true, content: [{ type: 'text' as const, text: error.message }] };
  }

  async handle(access: AgentAccess, req: IncomingMessage, res: ServerResponse, body?: unknown): Promise<void> {
    const header = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(header) ? header[0] : header;
    if (sessionId) {
      const session = this.#sessions.get(sessionId);
      if (!session || session.expires <= Date.now() || session.access.user.id !== access.user.id) {
        if (session) this.#remove(session);
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'session not found' }, id: null }));
        return;
      }
      session.expires = Date.now() + this.#ttl;
      const lease = session.workspace ? this.#leases.get(`${session.workspace}\0${access.user.id}`) : undefined;
      if (lease?.session === session.id) lease.expires = session.expires;
      if (req.method === 'GET') res.once('close', () => { this.#remove(session); });
      await session.transport?.handleRequest(req, res, body);
      if (req.method === 'DELETE') this.#remove(session);
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'session required' }, id: null }));
      return;
    }
    const session: Session = { id: '', access, workspace: null, expires: Date.now() + this.#ttl };
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        session.id = id;
        this.#sessions.set(id, session);
      },
    });
    const server = this.#createServer(session);
    session.transport = transport;
    session.server = server;
    transport.onclose = () => { this.#remove(session); };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
