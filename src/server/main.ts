import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createApp } from './app.ts';
import { parseWorkspaceFileLimits } from './config.ts';

export function main(): void {
  const database = process.env.DATABASE_PATH ?? './data/state.sqlite';
  const tokenFile = process.env.AGENTS_TOKEN_FILE;
  if (!tokenFile) throw new Error('Set AGENTS_TOKEN_FILE');
  const agents: unknown = JSON.parse(readFileSync(tokenFile, 'utf8'));
  const workspaces = (process.env.WORKSPACES ?? 'default').split(',').map((name) => name.trim()).filter(Boolean);
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const workspaceFileLimits = parseWorkspaceFileLimits(process.env.WORKSPACE_FILE_LIMITS);
  const app = createApp({ database, agents, workspaces, workspaceFileLimits });
  app.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      app.close();
      app.closeAllConnections();
    });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main();
