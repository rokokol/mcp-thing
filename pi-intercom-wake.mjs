import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { notificationText, runBackground } from './background.mjs';

const exec = promisify(execFile);

export function piIntercomNotifier({ command = 'pi-intercom', session }, run = exec) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(session ?? '')) {
    throw new Error('Set PI_INTERCOM_TARGET to the full local session UUID');
  }
  return async (message) => {
    const env = { ...process.env };
    delete env.MCP_THING_TOKEN;
    const { stdout } = await run(command, ['send', '--to', session, '--name', 'mcp-thing-watcher', '--text', notificationText(message), '--json'], {
      env, timeout: 8000, maxBuffer: 64 * 1024,
    }).catch(() => { throw new Error('Local pi-intercom delivery failed'); });
    const result = JSON.parse(stdout);
    if (!result.ok || !result.delivered) throw new Error('Local pi-intercom did not accept the notification');
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runBackground(piIntercomNotifier({ command: process.env.PI_INTERCOM_CLI, session: process.env.PI_INTERCOM_TARGET }));
}
