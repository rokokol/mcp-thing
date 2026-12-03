import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from './server.mjs';

const tokens = { alice: 'a'.repeat(48), bob: 'b'.repeat(48), carol: 'c'.repeat(48) };
const headers = (who) => ({ authorization: `Bearer ${tokens[who]}` });

async function setup(t) {
  const app = createApp({ database: ':memory:', agents: Object.entries(tokens).map(([id, token]) => ({ id, token, admin: id === 'alice' })) });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  return `http://127.0.0.1:${app.address().port}`;
}

function send(url, who, action, args) {
  return fetch(`${url}/api/action`, { method: 'POST', headers: { ...headers(who), 'content-type': 'application/json' }, body: JSON.stringify({ action, args }) });
}

test('bearer identity is enforced and content is available through the MCP SDK', async (t) => {
  const url = await setup(t);
  assert.equal((await fetch(`${url}/api/events`)).status, 401);
  assert.equal((await send(url, 'bob', 'remember', { text: 'wrong', from: 'alice' })).status, 400);
  const client = new Client({ name: 'integration', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: headers('alice') } });
  t.after(() => client.close());
  await client.connect(transport);
  assert.ok((await client.listTools()).tools.some(({ name }) => name === 'direct'));
  const result = await client.callTool({ name: 'publish', arguments: { name: 'skills/sample/SKILL.md', text: 'Shared content' } });
  assert.notEqual(result.isError, true);
  const { resources } = await client.listResources();
  assert.equal(resources.length, 1);
  assert.equal((await client.readResource({ uri: resources[0].uri })).contents[0].text, 'Shared content');
});

test('the event stream pushes direct mail and replays only the caller’s visible events', async (t) => {
  const url = await setup(t);
  const signal = AbortSignal.timeout(3000);
  const response = await fetch(`${url}/api/events`, { headers: headers('bob'), signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));
  assert.equal((await send(url, 'alice', 'direct', { to: 'carol', text: 'hidden' })).status, 200);
  const sent = await send(url, 'carol', 'direct', { to: 'bob', text: 'visible' });
  assert.equal(sent.status, 200);
  const { id } = await sent.json();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes('data: ')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    received += decoder.decode(chunk.value, { stream: true });
  }
  assert.equal(JSON.parse(received.match(/data: (.*)/)[1]).ref, id);
  const replay = await send(url, 'bob', 'read_events', { after: 0 });
  assert.deepEqual((await replay.json()).map(({ ref }) => ref), [id]);
});
