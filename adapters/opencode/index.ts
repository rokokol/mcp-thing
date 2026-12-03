import { createHash } from 'node:crypto';
import { notificationText, runBackground } from '../background.ts';
import type { Notify } from '../../src/client/notifications.ts';

interface OpenCodeConfig {
  url: string;
  session: string | undefined;
  password?: string | undefined;
  directory?: string | undefined;
}

export function opencodeNotifier({ url, session, password, directory }: OpenCodeConfig): Notify {
  const local = new URL(url);
  if (!['127.0.0.1', '[::1]'].includes(local.hostname) || !['http:', 'https:'].includes(local.protocol) || local.username || local.password) {
    throw new Error('OPENCODE_URL must be a loopback HTTP URL without credentials');
  }
  if (!session || !/^ses_[A-Za-z0-9]+$/.test(session)) throw new Error('Set OPENCODE_SESSION to one session ID');
  const endpoint = new URL(`/session/${session}/prompt_async`, local);
  if (directory) endpoint.searchParams.set('directory', directory);
  const headers = new Headers({ 'content-type': 'application/json' });
  if (password) headers.set('authorization', `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`);
  return async (message) => {
    const messageID = 'msg_' + createHash('sha256').update(message.id).digest('hex').slice(0, 26);
    const response = await fetch(endpoint, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ messageID, parts: [{ type: 'text', text: notificationText(message), synthetic: true }] }),
    });
    if (!response.ok) throw new Error(`OpenCode rejected the notification: HTTP ${String(response.status)}`);
  };
}

export function runOpenCode(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { OPENCODE_URL, OPENCODE_SESSION, OPENCODE_SERVER_PASSWORD, OPENCODE_DIRECTORY } = env;
  return runBackground(opencodeNotifier({
    url: OPENCODE_URL ?? 'http://127.0.0.1:4096',
    session: OPENCODE_SESSION,
    password: OPENCODE_SERVER_PASSWORD,
    directory: OPENCODE_DIRECTORY,
  }), env);
}

if (import.meta.main) await runOpenCode();
