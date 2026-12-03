import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://127.0.0.1:8787';
const token = process.env.SMOKE_TOKEN;
assert.ok(token);
const deadline = Date.now() + 5000;
for (;;) {
  const healthy = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) })
    .then(async (response) => response.ok && (await response.text()) === '{"ok":true}', () => false);
  if (healthy) break;
  assert.ok(Date.now() < deadline, 'The service did not become healthy');
  await delay(100);
}

for (const [path, contentType] of [['/', 'text/html'], ['/dashboard.js', 'text/javascript'], ['/dashboard.css', 'text/css']] as const) {
  const asset = await fetch(`${origin}${path}`);
  assert.equal(asset.status, 200);
  assert.ok(asset.headers.get('content-type')?.startsWith(contentType));
  assert.ok((await asset.text()).length > 0);
}
const unauthorized = await fetch(`${origin}/api/action`, { method: 'POST' });
assert.equal(unauthorized.status, 401);
await unauthorized.text();
const created = await fetch(`${origin}/api/action`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-mcp-thing-workspace': 'default', 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'task_create', args: { text: 'Write from the runtime container' } }),
});
assert.equal(created.status, 200);
assert.match(await created.text(), /"rev":1/);
console.log('The runtime image serves the dashboard and writes to SQLite');
