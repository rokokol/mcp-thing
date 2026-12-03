import { basename, dirname, join } from 'node:path';

export function databaseFor(base: string, workspace: string, defaultWorkspace: string): string {
  if (workspace === defaultWorkspace || base === ':memory:') return base;
  return join(dirname(base), `.${workspace}.${basename(base)}`);
}
