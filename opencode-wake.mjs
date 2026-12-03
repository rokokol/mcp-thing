import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { notificationText, runBackground } from './background.mjs';

export function opencodeNotifier({ url, session, password, directory }) {
  const local = new URL(url);
  if (!['127.0.0.1', '[::1]'].includes(local.hostname) || !['http:', 'https:'].includes(local.protocol) || local.username || local.password) {
    throw new Error('OPENCODE_URL must be a loopback HTTP URL without credentials');
  }
  if (!/^ses_[A-Za-z0-9]+$/.test(session ?? '')) throw new Error('Set OPENCODE_SESSION to one session ID');
  const endpoint = new URL(`/session/${session}/prompt_async`, local);
  if (directory) endpoint.searchParams.set('directory', directory);
  const headers = { 'content-type': 'application/json' };
  if (password) headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  return async (message) => {
    const messageID = 'msg_' + createHash('sha256').update(message.id).digest('hex').slice(0, 26);
    const response = await fetch(endpoint, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ messageID, parts: [{ type: 'text', text: notificationText(message), synthetic: true }] }),
    });
    if (!response.ok) throw new Error(`OpenCode rejected the notification: HTTP ${response.status}`);
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { OPENCODE_URL, OPENCODE_SESSION, OPENCODE_SERVER_PASSWORD, OPENCODE_DIRECTORY } = process.env;
  await runBackground(opencodeNotifier({ url: OPENCODE_URL ?? 'http://127.0.0.1:4096', session: OPENCODE_SESSION, password: OPENCODE_SERVER_PASSWORD, directory: OPENCODE_DIRECTORY }));
}
