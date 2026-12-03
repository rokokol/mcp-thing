import type { ServerResponse } from 'node:http';
import type { User } from '../domain/actions.ts';
import type { Store } from '../domain/workspace.ts';
import { respondError } from './http.ts';

export function notify(store: Store, user: User, res: ServerResponse, after: number): void {
  let cursor = after;
  let closed = false;
  let paused = false;
  let pending: NodeJS.Immediate | undefined;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();

  function flush() {
    if (closed || paused || pending) return;
    try {
      const events = store.events(user, cursor);
      for (const event of events) {
        cursor = event.seq;
        if (!res.write(`id: ${String(cursor)}\ndata: ${JSON.stringify(event)}\n\n`)) {
          paused = true;
          return;
        }
      }
      if (events.length === 100) {
        pending = setImmediate(() => {
          pending = undefined;
          flush();
        });
      }
    } catch (error) {
      closed = true;
      respondError(res, error);
    }
  }

  const heartbeat = setInterval(() => {
    if (closed) return;
    store.touch(user.id);
    if (!paused && !res.write(': heartbeat\n\n')) paused = true;
  }, 15_000);
  heartbeat.unref();
  store.on('change', flush);
  res.on('drain', () => { paused = false; flush(); });
  res.once('close', () => {
    closed = true;
    clearInterval(heartbeat);
    if (pending) clearImmediate(pending);
    store.off('change', flush);
  });
  flush();
}
