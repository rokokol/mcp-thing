import type { IncomingMessage, ServerResponse } from 'node:http';
import { defaultMaxFileSize, Fault, maxFileBase64 } from '../domain/actions.ts';

const defaultBodyLimit = maxFileBase64(defaultMaxFileSize) + 1024;

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export async function readJson(req: IncomingMessage, bodyLimit = defaultBodyLimit): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new Fault('expected application/json', 415);
  }
  if (Number(req.headers['content-length']) > bodyLimit) throw new Fault('request too large', 413);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(part)) throw new TypeError('Expected a request body buffer');
    length += part.length;
    if (length > bodyLimit) {
      req.resume();
      throw new Fault('request too large', 413);
    }
    chunks.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Fault('invalid JSON');
  }
}

export function respondError(res: ServerResponse, error: unknown): void {
  if (!(error instanceof Fault)) console.error(error);
  if (res.headersSent || res.destroyed) {
    res.end();
    return;
  }
  if (error instanceof Fault) {
    json(res, error.status, { error: error.message });
  } else {
    json(res, 500, { error: 'internal error' });
  }
}
