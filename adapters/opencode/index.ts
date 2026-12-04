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
  const v1 = new URL(`/session/${session}/prompt_async`, local);
  const v2 = new URL(`/api/session/${session}/prompt`, local);
  if (directory) {
    v1.searchParams.set('directory', directory);
    v2.searchParams.set('directory', directory);
  }
  const headers = new Headers({ 'content-type': 'application/json' });
  if (password) headers.set('authorization', `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`);
  let version: Promise<'v1' | 'v2'> | undefined;
  const detect = (): Promise<'v1' | 'v2'> => (version ??= (async () => {
    const response = await fetch(new URL('/api/info', local), { headers, redirect: 'error', signal: AbortSignal.timeout(5_000) });
    const type = response.headers.get('content-type') ?? '';
    return response.ok && type.includes('application/json') ? 'v2' : 'v1';
  })());
  return async (message) => {
    const messageID = 'msg_' + createHash('sha256').update(message.id).digest('hex').slice(0, 26);
    const text = notificationText(message);
    const v2Server = await detect() === 'v2';
    const response = await fetch(v2Server ? v2 : v1, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
      body: JSON.stringify(v2Server
        ? { id: messageID, text }
        : { messageID, parts: [{ type: 'text', text, synthetic: true }] }),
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
