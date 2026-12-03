import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Notify } from '../../src/client/notifications.ts';
import { isRecord } from '../../src/client/values.ts';
import { notificationText, runBackground } from '../background.ts';

interface IntercomConfig {
  session: string | undefined;
  command?: string | undefined;
}

type Run = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string }>;

export function piIntercomNotifier({ command = 'pi-intercom', session }: IntercomConfig, run: Run = promisify(execFile)): Notify {
  if (!session || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(session)) {
    throw new Error('Set PI_INTERCOM_TARGET to the full local session UUID');
  }
  return async (message) => {
    const env = { ...process.env };
    delete env.MCP_THING_TOKEN;
    const { stdout } = await run(command, ['send', '--to', session, '--name', 'mcp-thing-watcher', '--text', notificationText(message), '--json'], {
      env, timeout: 8000, maxBuffer: 64 * 1024,
    }).catch(() => { throw new Error('Local pi-intercom delivery failed'); });
    const result: unknown = JSON.parse(stdout);
    if (!isRecord(result) || result.ok !== true || result.delivered !== true) {
      throw new Error('Local pi-intercom did not accept the notification');
    }
  };
}

export function runPiIntercom(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return runBackground(piIntercomNotifier({ command: env.PI_INTERCOM_CLI, session: env.PI_INTERCOM_TARGET }), env);
}

if (import.meta.main) await runPiIntercom();
