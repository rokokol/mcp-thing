import { asError, isRecord } from './values.ts';

export interface WorkspaceEvent {
  seq: number;
  type: string;
  ref: string;
  actor: string;
  time: number;
  watchers: string[];
}

export interface WatchOptions {
  signal?: AbortSignal;
  onError?: (error: Error) => void;
  onOpen?: () => void;
}

export interface WorkspaceClient {
  action(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  watch(after: number, onEvent: (event: WorkspaceEvent) => void | Promise<void>, options?: WatchOptions): Promise<void>;
}

export interface WorkspaceList { agent: string; workspaces: string[] }

const initialDelay = 500;

class AuthError extends Error {
  constructor(status: number) {
    super(`Event stream rejected token: HTTP ${String(status)}`);
  }
}

function isWorkspaceEvent(value: unknown): value is WorkspaceEvent {
  return isRecord(value)
    && typeof value.seq === 'number' && Number.isSafeInteger(value.seq)
    && typeof value.type === 'string'
    && typeof value.ref === 'string'
    && typeof value.actor === 'string'
    && typeof value.time === 'number' && Number.isFinite(value.time)
    && Array.isArray(value.watchers) && value.watchers.every((item: unknown) => typeof item === 'string');
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export async function listWorkspaces(base: string | URL, token: string, signal?: AbortSignal): Promise<WorkspaceList> {
  const response = await fetch(new URL('/api/workspaces', base), {
    headers: { authorization: `Bearer ${token}` }, signal: signal ?? null, redirect: 'error',
  });
  if (!response.ok) throw new Error(`Workspace list failed: HTTP ${String(response.status)}`);
  const value: unknown = await response.json();
  if (!isRecord(value) || typeof value.agent !== 'string' || !Array.isArray(value.workspaces)
    || !value.workspaces.every((item: unknown) => typeof item === 'string')) {
    throw new Error('Invalid workspace list response');
  }
  return { agent: value.agent, workspaces: value.workspaces };
}

export function createClient(base: string | URL, token: string, workspace?: string): WorkspaceClient {
  const url = new URL(base);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (workspace) headers['x-mcp-thing-workspace'] = workspace;
  return {
    async action(name, args = {}, signal) {
      const response = await fetch(new URL('/api/action', url), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ action: name, args }), signal: signal ?? null,
      });
      if (!response.ok) throw new Error(`Action ${name} failed: HTTP ${String(response.status)}`);
      const result: unknown = await response.json();
      return result;
    },
    async watch(after, onEvent, { signal, onError, onOpen } = {}) {
      let resume = after;
      let delay = initialDelay;
      while (!signal?.aborted) {
        try {
          const response = await fetch(new URL('/api/events', url), {
            headers: { ...headers, 'last-event-id': String(resume) }, signal: signal ?? null,
          });
          if (response.status === 401 || response.status === 403) throw new AuthError(response.status);
          if (!response.ok || !response.body) throw new Error(`Event stream failed: HTTP ${String(response.status)}`);
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          let pending = '';
          try {
            onOpen?.();
            while (!signal?.aborted) {
              const { value, done } = await reader.read();
              if (done) throw new Error('Event stream closed');
              pending += value;
              let end: number;
              while (!signal?.aborted && (end = pending.indexOf('\n\n')) !== -1) {
                const frame = pending.slice(0, end);
                pending = pending.slice(end + 2);
                const data = frame.split('\n').find((line) => line.startsWith('data: '));
                if (!data) continue;
                const event: unknown = JSON.parse(data.slice(6));
                if (!isWorkspaceEvent(event) || event.seq <= resume) continue;
                await onEvent(event);
                resume = event.seq;
                delay = initialDelay;
              }
            }
          } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          }
        } catch (error) {
          if (signal?.aborted) return;
          if (error instanceof AuthError) throw error;
          onError?.(asError(error));
        }
        await pause(delay, signal);
        delay = Math.min(delay * 2, 10_000);
      }
    },
  };
}
