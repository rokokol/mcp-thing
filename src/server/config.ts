import { workspaceId } from './auth.ts';

export function parseWorkspaceFileLimits(value: string | undefined): Record<string, number> {
  const limits: Record<string, number> = {};
  if (!value?.trim()) return limits;
  for (const entry of value.split(',')) {
    const separator = entry.indexOf('=');
    const workspace = entry.slice(0, separator);
    const size = entry.slice(separator + 1);
    if (separator < 1 || !workspaceId.safeParse(workspace).success || !/^\d+$/.test(size)) {
      throw new Error('WORKSPACE_FILE_LIMITS must use workspace=size pairs separated by commas');
    }
    const maxFileSize = Number(size);
    if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) throw new Error('WORKSPACE_FILE_LIMITS values must be a positive integer');
    if (Object.hasOwn(limits, workspace)) throw new Error(`WORKSPACE_FILE_LIMITS has duplicate workspace ${workspace}`);
    limits[workspace] = maxFileSize;
  }
  return limits;
}
