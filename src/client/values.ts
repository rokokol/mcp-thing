export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
