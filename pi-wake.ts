import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createClient, directText, watchDirect } from './watcher.mjs';

export default function activate(pi: ExtensionAPI) {
  let controller: AbortController | undefined;
  pi.on('session_start', (_event, ctx) => {
    controller?.abort();
    const url = process.env.MCP_THING_URL;
    const token = process.env.MCP_THING_TOKEN;
    const senders = new Set((process.env.MCP_THING_WAKE_FROM ?? '').split(',').map((name) => name.trim()).filter(Boolean));
    if (!ctx.hasUI || !url || !token || !senders.size) return;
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
