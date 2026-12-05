import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { Notify } from '../../src/client/notifications.ts';
import { notificationText, runBackground } from '../background.ts';

interface CodexConfig {
  session: string | undefined;
  socket: string | undefined;
  command?: string | undefined;
  env?: NodeJS.ProcessEnv;
}

type Run = (
  command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<unknown>;

export function codexNotifier(
  { session, socket, command = 'codex', env = process.env }: CodexConfig, run: Run = promisify(execFile),
): Notify {
  if (!session || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(session)) {
    throw new Error('Set CODEX_SESSION to the full local thread UUID');
  }
  if (!socket?.startsWith('/') || socket.startsWith('//') || !isAbsolute(socket) || /[\0\r\n]/.test(socket)) {
    throw new Error('Set CODEX_SOCKET to an absolute Unix socket path');
  }
  const childEnv = { ...env };
  delete childEnv.MCP_THING_TOKEN;
  return async (message) => {
    await run(command, ['queue', '--remote', `unix://${socket}`, '--thread', session, '--message', notificationText(message)], {
      env: childEnv, timeout: 8000, maxBuffer: 64 * 1024,
    }).catch(() => { throw new Error('Codex did not accept the notification'); });
  };
}

export function runCodex(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { CODEX_SESSION: session, CODEX_SOCKET: socket, CODEX_CLI: command } = env;
  return runBackground(codexNotifier({ session, socket, command, env }), env);
}

if (import.meta.main) await runCodex();
