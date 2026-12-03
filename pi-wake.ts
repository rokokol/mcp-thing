import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createClient, directText, watchDirect } from './watcher.mjs';

interface WakeConfig {
  url?: string;
  tokenFile?: string;
}

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Read the endpoint and token file from the Pi config, then take only the senders from the
 * environment. Wake stays opt-in: a config alone does not start a turn
 */
export function loadPiWakeSettings(env: NodeJS.ProcessEnv = process.env) {
  const file = present(env.MCP_THING_CONFIG) ?? join(homedir(), '.pi/agent/mcp-thing.json');
  let config: WakeConfig = {};
  try {
    config = JSON.parse(readFileSync(file, 'utf8')) as WakeConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const url = present(env.MCP_THING_URL) ?? present(config.url);
  const token = present(env.MCP_THING_TOKEN)
    ?? (present(config.tokenFile) ? readFileSync(config.tokenFile!, 'utf8').trim() : undefined);
  const senders = new Set((present(env.MCP_THING_WAKE_FROM) ?? '').split(',').map((name) => name.trim()).filter(Boolean));
  if (!url || !token || !senders.size) return undefined;
  return { url, token, senders };
}

export default function activate(pi: ExtensionAPI) {
  let controller: AbortController | undefined;
  pi.on('session_start', (_event, ctx) => {
    controller?.abort();
    if (!ctx.hasUI) return;
    let settings;
    try {
      settings = loadPiWakeSettings();
    } catch (error) {
      ctx.ui.notify(`MCP Thing configuration: ${String(error)}`, 'error');
      return;
    }
    if (!settings) return;
    const { url, token, senders } = settings;
    controller = new AbortController();
    const { signal } = controller;
    void watchDirect(createClient(url, token), (message) => {
      if (!signal.aborted && senders.has(message.from)) {
        pi.sendMessage({ customType: 'mcp-thing-direct', content: directText(message), display: true }, {
          triggerTurn: true, deliverAs: 'followUp',
        });
      }
    }, { signal, onError: (error) => ctx.ui.notify(String(error), 'warning') }).catch((error) => {
      if (!signal.aborted) ctx.ui.notify(String(error), 'error');
    });
  });
  pi.on('session_shutdown', () => controller?.abort());
}
