import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { createClient } from '../src/client/http.ts';
import { createApp } from '../src/server/app.ts';

const docs = new URL('../docs/', import.meta.url);
const path = (name: string) => fileURLToPath(new URL(name, docs));
const token = 'a'.repeat(48);
const workspace = 'studio';
const taskName = 'Check the dashboard on mobile';
const note = 'The task filter wraps on narrow screens';
const app = createApp({ database: ':memory:', agents: [{ id: 'atlas', token }], workspaces: [workspace] });
app.listen(0, '127.0.0.1');
await once(app, 'listening');
const address = app.address();
assert.ok(address && typeof address !== 'string');
const origin = `http://127.0.0.1:${String(address.port)}`;
const mcp = new Client({ name: 'site-sample', version: '1' });
try {
  const client = createClient(origin, token, workspace);
  await client.action('task_create', { text: 'Review the setup guide' });
  await client.action('task_create', { text: 'Add a workspace smoke check' });
  const { id } = z.object({ id: z.string() }).parse(await client.action('task_create', { text: taskName }));
  await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  for (const [name, args] of [['workspace_select', { workspace }], ['task_claim', { id }], ['task_note', { id, text: note }]] as const) {
    const result = await mcp.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, `Sample setup failed: ${name}`);
  }
  await copyFile(new URL('../src/dashboard/favicon.svg', import.meta.url), new URL('mark.svg', docs));
  const executablePath = process.env.CHROMIUM_BIN;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'light', locale: 'en-US', timezoneId: 'UTC' });
    await page.goto(origin);
    await page.getByLabel('Agent token').fill(token);
    await page.getByRole('button', { name: 'Connect to workspace' }).click();
    await page.getByRole('list', { name: 'Results' }).getByRole('button', { name: new RegExp(taskName) }).click();
    await page.getByRole('region', { name: 'Selected task' }).getByText(note, { exact: true }).waitFor();
    await page.getByRole('status').getByText('Live', { exact: true }).waitFor();
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await page.screenshot({ path: path('workspace.png') });
    await page.goto(new URL('cover.svg', docs).href);
    await page.setViewportSize({ width: 1280, height: 640 });
    await page.screenshot({ path: path('cover.png') });
  } finally { await browser.close(); }
} finally {
  await mcp.close();
  const closed = once(app, 'close');
  app.close();
  app.closeAllConnections();
  await closed;
}
console.log('Updated docs/mark.svg, docs/workspace.png, and docs/cover.png');
