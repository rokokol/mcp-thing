import { notificationText, runBackground } from '../background.ts';
import type { Notify } from '../../src/client/notifications.ts';

export function claudeWorkerNotifier(write: (line: string) => Promise<void>): Notify {
  return (message) => write(`${JSON.stringify(notificationText(message))}\n`);
}

if (import.meta.main) {
  await runBackground(claudeWorkerNotifier((line) => new Promise((resolve, reject) => {
    process.stdout.write(line, (error) => { if (error) reject(error); else resolve(); });
  })));
}
