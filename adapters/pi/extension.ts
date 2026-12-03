import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createClient, listWorkspaces, type WorkspaceClient } from '../../src/client/http.ts';
import { directText, watchNotifications, watchText } from '../../src/client/notifications.ts';
import { asError, isRecord } from '../../src/client/values.ts';

function present(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function readConfig(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const file = present(env.MCP_THING_CONFIG) ?? join(homedir(), '.pi/agent/mcp-thing.json');
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(parsed)) throw new Error('The Pi config must be a JSON object');
    return parsed;
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ENOENT') throw error;
    return {};
  }
}

export function loadPiConnection(env: NodeJS.ProcessEnv = process.env): { url: string; token: string; workspace?: string } | undefined {
  const config = readConfig(env);
  const url = present(env.MCP_THING_URL) ?? present(config.url);
  const workspace = present(env.MCP_THING_WORKSPACE) ?? present(config.workspace);
  const tokenFile = present(config.tokenFile);
  const token = present(env.MCP_THING_TOKEN)
    ?? (tokenFile ? present(readFileSync(tokenFile, 'utf8')) : undefined);
  return url && token ? { url, token, ...(workspace ? { workspace } : {}) } : undefined;
}

const noParameters = { type: 'object', properties: {}, additionalProperties: false };

type WakeContext = Pick<ExtensionContext, 'hasUI'> & { ui: Pick<ExtensionContext['ui'], 'notify'> };

type WakeAPI = Pick<ExtensionAPI, 'registerTool' | 'sendMessage'> & {
  on(event: 'session_shutdown', handler: () => void): void;
  registerCommand(name: string, command: {
    description: string;
    handler: (args: string, ctx: WakeContext) => Promise<void>;
  }): void;
};

function activate(pi: WakeAPI): void {
  const sessionId = randomUUID();
  let client: WorkspaceClient | undefined;
  let controller: AbortController | undefined;
  let heartbeat: NodeJS.Timeout | undefined;

  const stop = () => {
    clearInterval(heartbeat);
    heartbeat = undefined;
    controller?.abort();
    controller = undefined;
    const active = client;
    client = undefined;
    if (active) void active.action('watch_release', { session: sessionId }).catch(() => undefined);
  };

  const start = async (ctx: WakeContext) => {
    stop();
    if (!ctx.hasUI) return { ok: false, reason: 'This session has no interactive UI' };
    let connection;
    try {
      connection = loadPiConnection();
    } catch (error) {
      return { ok: false, reason: `MCP Thing configuration: ${asError(error).message}` };
    }
    if (!connection) return { ok: false, reason: 'MCP Thing is not configured; no endpoint or token was found' };
    const available = await listWorkspaces(connection.url, connection.token);
    if (connection.workspace && !available.workspaces.includes(connection.workspace)) {
      return { ok: false, reason: 'Configured workspace is not allowed for this token' };
    }
    if (!connection.workspace && available.workspaces.length !== 1) {
      return { ok: false, reason: 'Set workspace in the MCP Thing config when this token can open more than one workspace' };
    }
    const workspace = connection.workspace ?? available.workspaces[0];
    if (!workspace) return { ok: false, reason: 'This token has no workspace' };
    const active = createClient(connection.url, connection.token, workspace);
    try {
      await active.action('watch_claim', { session: sessionId });
    } catch (error) {
      return { ok: false, reason: asError(error).message };
    }
    client = active;
    controller = new AbortController();
    const { signal } = controller;
    heartbeat = setInterval(() => {
      void active.action('watch_heartbeat', { session: sessionId }, signal).catch((error: unknown) => {
        if (signal.aborted) return;
        stop();
        if (ctx.hasUI) ctx.ui.notify(`MCP Thing watcher stopped: ${asError(error).message}`, 'warning');
      });
    }, 15_000);
    heartbeat.unref();
    void watchNotifications(active, (message) => {
      if (signal.aborted) return;
      const content = message.kind === 'direct' ? directText(message) : watchText(message);
      pi.sendMessage({ customType: 'mcp-thing-update', content, display: true }, {
        triggerTurn: true, deliverAs: 'followUp',
      });
    }, {
      signal,
      allEvents: true,
      onError: (error) => { if (ctx.hasUI) ctx.ui.notify(String(error), 'warning'); },
    }).catch((error: unknown) => {
      if (!signal.aborted && ctx.hasUI) ctx.ui.notify(asError(error).message, 'error');
    });
    return { ok: true, reason: 'Watching all MCP Thing updates in this session' };
  };

  pi.registerTool({
    name: 'mcp_thing_watch_start',
    label: 'Start MCP Thing watcher',
    description: 'Listen for all MCP Thing workspace updates in this session. The server allows only one watcher per agent.',
    parameters: noParameters,
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const result = await start(ctx);
      return { content: [{ type: 'text', text: result.reason }], details: result };
    },
  });

  pi.registerTool({
    name: 'mcp_thing_watch_stop',
    label: 'Stop MCP Thing watcher',
    description: 'Stop the MCP Thing watcher in this session and release its lease',
    parameters: noParameters,
    execute() {
      stop();
      return Promise.resolve({ content: [{ type: 'text', text: 'MCP Thing watcher stopped' }], details: { ok: true } });
    },
  });

  pi.registerCommand('mcp-thing-watch', {
    description: 'Start the MCP Thing watcher in this session. Use "off" to stop',
    async handler(args, ctx) {
      if (args.trim() === 'off') {
        stop();
        ctx.ui.notify('MCP Thing watcher stopped', 'info');
        return;
      }
      const result = await start(ctx);
      ctx.ui.notify(result.reason, result.ok ? 'info' : 'error');
    },
  });

  pi.on('session_shutdown', stop);
}

export default (activate satisfies (pi: ExtensionAPI) => void);
