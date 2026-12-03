import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createClient } from '../src/client/http.ts';

const event = { seq: 4, type: 'task', ref: 'a', actor: 'alice', time: 23, watchers: [] };

async function listen(handler: Parameters<typeof createServer>[1], cleanup: (close: () => void) => void) {
  const server = createServer(handler);
  cleanup(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return createClient(`http://127.0.0.1:${String(address.port)}`, 'fixture');
}

void test('watch resumes from the last accepted event after a failed delivery', { timeout: 5000 }, async (t) => {
  const requests: (string | string[] | undefined)[] = [];
  const client = await listen((req, res) => {
    requests.push(req.headers['last-event-id']);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end([event, { ...event, seq: 5 }].map((item) => `data: ${JSON.stringify(item)}\n\n`).join(''));
  }, (close) => { t.after(close); });
  const controller = new AbortController();
  const deliveries: number[] = [];
  const errors: Error[] = [];
  await client.watch(3, (item) => {
    deliveries.push(item.seq);
    if (deliveries.length === 2) throw new Error('Rejected delivery');
    if (item.seq === 5) controller.abort();
  }, { signal: controller.signal, onError: (error) => { errors.push(error); } });
  assert.deepEqual(requests, ['3', '4']);
  assert.deepEqual(deliveries, [4, 5, 5]);
  assert.equal(errors.length, 1);
});

void test('watch stops on rejection of the bearer token', { timeout: 3000 }, async (t) => {
  let requests = 0;
  const client = await listen((req, res) => {
    requests += 1;
    res.writeHead(req.headers.authorization === 'Bearer fixture' ? 403 : 500).end();
  }, (close) => { t.after(close); });
  await assert.rejects(client.watch(0, () => { assert.fail('Unexpected event'); }, { signal: t.signal }), /HTTP 403/);
  assert.equal(requests, 1);
});

void test('watch discards invalid event shapes without advancing the cursor', { timeout: 3000 }, async (t) => {
  const client = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end([{ ...event, watchers: [false] }, event].map((item) => `data: ${JSON.stringify(item)}\n\n`).join(''));
  }, (close) => { t.after(close); });
  const controller = new AbortController();
  const deliveries: unknown[] = [];
  await client.watch(3, (item) => {
    deliveries.push(item);
    controller.abort();
  }, { signal: controller.signal });
  assert.deepEqual(deliveries, [event]);
});
