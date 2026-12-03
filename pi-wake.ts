import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createClient, directText, watchNotifications, watchText } from './watcher.mjs';

interface WakeConfig {
  url?: string;
  tokenFile?: string;
}

interface UiContext {
  hasUI: boolean;
  ui: { notify(message: string, type?: 'info' | 'warning' | 'error'): void };
}

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function readConfig(env: NodeJS.ProcessEnv): WakeConfig {
  const file = present(env.MCP_THING_CONFIG) ?? join(homedir(), '.pi/agent/mcp-thing.json');
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as WakeConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {};
  }
}

/**
 * Read the endpoint and token file from the Pi config. No environment variable is needed
 * when the declarative install wrote the config file
 */
export function loadPiConnection(env: NodeJS.ProcessEnv = process.env) {
  const config = readConfig(env);
  const url = present(env.MCP_THING_URL) ?? present(config.url);
  const token = present(env.MCP_THING_TOKEN)
    ?? (present(config.tokenFile) ? readFileSync(config.tokenFile!, 'utf8').trim() : undefined);
  return url && token ? { url, token } : undefined;
}

export default function activate(pi: ExtensionAPI) {
  const sessionId = randomUUID();
  let client: ReturnType<typeof createClient> | undefined;
  let controller: AbortController | undefined;
  let heartbeat: NodeJS.Timeout | undefined;

  const stop = () => {
    clearInterval(heartbeat);
    heartbeat = undefined;
    controller?.abort();
    controller = undefined;
    const active = client;
    client = undefined;
    if (active) void active.action('watch_release', { session: sessionId }).catch(() => {});
  };

  const start = async (ctx: UiContext) => {
    stop();
    if (!ctx.hasUI) return { ok: false, reason: 'This session has no interactive UI' };
    let connection;
    try {
      connection = loadPiConnection();
    } catch (error) {
      return { ok: false, reason: `MCP Thing configuration: ${String(error)}` };
    }
    if (!connection) return { ok: false, reason: 'MCP Thing is not configured; no endpoint or token was found' };
    const active = createClient(connection.url, connection.token);
    try {
      await active.action('watch_claim', { session: sessionId });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    client = active;
    controller = new AbortController();
    const { signal } = controller;
    heartbeat = setInterval(() => {
      void active.action('watch_heartbeat', { session: sessionId }).catch((error) => {
        stop();
        if (ctx.hasUI) ctx.ui.notify(`MCP Thing watcher stopped: ${error.message}`, 'warning');
      });
    }, 15_000);
    heartbeat.unref?.();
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
    }).catch((error) => {
      if (!signal.aborted && ctx.hasUI) ctx.ui.notify(String(error), 'error');
    });
    return { ok: true, reason: 'Watching all MCP Thing updates in this session' };
  };

  pi.registerTool?.({
    name: 'mcp_thing_watch_start',
    label: 'Start MCP Thing watcher',
    description: 'Listen for all MCP Thing workspace updates in this session. The server allows one watcher per agent, so a second session is refused while this one holds the lease',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const result = await start(ctx as UiContext);
      return { content: [{ type: 'text', text: result.reason }], details: result };
    },
  });

  pi.registerTool?.({
    name: 'mcp_thing_watch_stop',
    label: 'Stop MCP Thing watcher',
    description: 'Stop the MCP Thing watcher in this session and release its lease',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      stop();
      return { content: [{ type: 'text', text: 'MCP Thing watcher stopped' }], details: { ok: true } };
    },
  });

  pi.registerCommand?.('mcp-thing-watch', {
    description: 'Start watching all MCP Thing updates in this session; use "off" to stop',
    handler: async (args, ctx) => {
      if (args.trim() === 'off') {
        stop();
        ctx.ui.notify('MCP Thing watcher stopped', 'info');
        return;
      }
      const result = await start(ctx as UiContext);
      ctx.ui.notify(result.reason, result.ok ? 'info' : 'error');
    },
  });

  pi.on('session_shutdown', stop);
}
