import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server/app.ts';
import { z } from 'zod';
import { createClient } from '../src/client/http.ts';

void test('the dashboard filters tasks and exchanges private chat messages in a browser', { timeout: 20_000 }, async (t) => {
  const alice = 'a'.repeat(48);
  const bob = 'b'.repeat(48);
  const app = createApp({ database: ':memory:', agents: [{ id: 'alice', token: alice }, { id: 'bob', token: bob }] });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    const closed = once(app, 'close');
    app.close();
    app.closeAllConnections();
    await closed;
  });
  const address = app.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${String(address.port)}`;
  const client = createClient(origin, alice, 'default');
  await client.action('task_create', { text: 'Filter needle' });
  await client.action('task_create', { text: 'Another task' });
  const fullTaskText = `Long task title ${'x'.repeat(160)}`;
  await client.action('task_create', { text: fullTaskText });
  const completedText = 'Completed task';
  const task = z.object({ id: z.string() }).parse(await client.action('task_create', { text: completedText }));
  const mcp = new Client({ name: 'dashboard-test', version: '0' });
  try {
    await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { authorization: `Bearer ${alice}` } } }));
    const selected = await mcp.callTool({ name: 'workspace_select', arguments: { workspace: 'default' } });
    assert.notEqual(selected.isError, true);
    const claimed = await mcp.callTool({ name: 'task_claim', arguments: { id: task.id } });
    const [{ text }] = z.tuple([z.object({ type: z.literal('text'), text: z.string() })]).parse(claimed.content);
    const { rev } = z.object({ rev: z.number() }).parse(JSON.parse(text));
    const completed = await mcp.callTool({ name: 'task_update', arguments: { id: task.id, rev, status: 'done' } });
    assert.notEqual(completed.isError, true);
  } finally { await mcp.close(); }
  await createClient(origin, bob, 'default').action('chat_send', { text: 'Other private thread' });
  const direct = z.object({ id: z.string() }).parse(await createClient(origin, bob, 'default').action('direct', { to: 'alice', text: 'Read direct message' }));
  await client.action('read_direct', { id: direct.id });

  const executablePath = process.env.CHROMIUM_BIN;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (error) => { errors.push(error.message); });
    await page.goto(origin);
    const theme = page.locator('#login [data-theme-select]');
    assert.equal(await theme.inputValue(), 'system');
    await theme.selectOption('dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.reload();
    assert.equal(await page.locator('#login [data-theme-select]').inputValue(), 'dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.locator('#login [data-theme-select]').selectOption('system');
    assert.equal(await page.locator('#login [data-theme-select]').inputValue(), 'system');
    await page.getByLabel('Agent token').fill(alice);
    await page.getByRole('button', { name: 'Connect to workspace' }).click();
    const openTask = page.getByText('Another task', { exact: true });
    const completedTask = page.getByText(completedText, { exact: true });
    const statusFilter = page.getByRole('combobox', { name: 'Task status' });
    await openTask.waitFor();
    assert.equal(await completedTask.count(), 0);
    await statusFilter.selectOption({ label: 'Done' });
    await completedTask.waitFor();
    assert.equal(await openTask.count(), 0);
    await statusFilter.selectOption({ label: 'All statuses' });
    await openTask.waitFor();
    assert.equal(await completedTask.count(), 1);
    const taskRow = page.getByRole('listitem').filter({ hasText: 'Long task title' });
    await taskRow.getByRole('button', { name: 'View' }).click();
    await page.locator('#detail-body').getByText(fullTaskText, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Close detail' }).click();
    await page.getByRole('searchbox').fill('needle');
    await page.getByText('Another task', { exact: true }).waitFor({ state: 'detached' });
    await page.getByText('Filter needle', { exact: true }).waitFor();

    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await page.getByRole('button', { name: 'Write message' }).click();
    await page.getByRole('textbox', { name: 'Message' }).fill('Hello from the user');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.getByText('Hello from the user', { exact: true }).waitFor();
    await page.getByText('You', { exact: true }).waitFor();
    await client.action('chat_reply', { text: '<em>Agent reply as plain text</em>' });
    await page.getByText('<em>Agent reply as plain text</em>', { exact: true }).waitFor();
    const posts = page.getByRole('list', { name: 'Results' }).getByRole('listitem');
    assert.match(await posts.first().innerText(), /Hello from the user/);
    assert.match(await posts.last().innerText(), /Agent reply as plain text/);
    assert.equal(await page.getByText('Other private thread', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Edit', exact: true }).count(), 0);

    await page.getByRole('link', { name: 'Direct messages', exact: true }).click();
    await page.getByText('Read direct message', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Write message' }).isVisible(), false);
    await page.reload();
    await page.getByRole('link', { name: 'Chat', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.reload();
    await page.getByLabel('Agent token').waitFor();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

void test('the dashboard chooses an allowed workspace and switches without mixing records', { timeout: 20_000 }, async (t) => {
  const alice = 'a'.repeat(48);
  const bob = 'b'.repeat(48);
  const app = createApp({
    database: ':memory:', workspaces: ['one', 'two'],
    agents: [
      { id: 'alice', token: alice, workspaces: ['one', 'two'] },
      { id: 'bob', token: bob, workspaces: ['one'] },
    ],
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    const closed = once(app, 'close');
    app.close();
    app.closeAllConnections();
    await closed;
  });
  const address = app.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${String(address.port)}`;
  const client = createClient(origin, alice, 'one');
  await client.action('task_create', { text: 'Task in one' });
  await createClient(origin, bob, 'one').action('journal_add', {
    entry: { type: 'KEY', text: 'Keep the state file', why: 'Resume after restart' },
  });
  await createClient(origin, alice, 'two').action('task_create', { text: 'Task in two' });
  const executablePath = process.env.CHROMIUM_BIN;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (error) => { errors.push(error.message); });
    await page.goto(origin);
    const theme = page.locator('#login [data-theme-select]');
    assert.equal(await theme.inputValue(), 'system');
    await theme.selectOption('dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.reload();
    assert.equal(await page.locator('#login [data-theme-select]').inputValue(), 'dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.locator('#login [data-theme-select]').selectOption('system');
    assert.equal(await page.locator('#login [data-theme-select]').inputValue(), 'system');
    await page.getByLabel('Agent token').fill(alice);
    await page.getByRole('button', { name: 'Connect to workspace' }).click();
    await page.locator('#workspace-dialog').waitFor();
    assert.deepEqual(await page.locator('#workspace-choice option').evaluateAll((options) => options.map((option) => option.textContent)), ['one', 'two']);
    await page.locator('#workspace-choice').selectOption('two');
    await page.getByRole('button', { name: 'Open workspace' }).click();
    await page.getByText('Task in two', { exact: true }).waitFor();
    assert.equal(await page.getByText('Task in one', { exact: true }).count(), 0);
    await page.locator('#workspace-switch').selectOption('one');
    await page.getByText('Task in one', { exact: true }).waitFor();
    assert.equal(await page.getByText('Task in two', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('link', { name: 'Private memory' }).count(), 0);
    const journal = page.getByRole('link', { name: 'Journal', exact: true });
    await journal.click();
    await page.getByRole('searchbox').fill('resume after restart');
    await page.getByText('Keep the state file', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Read', exact: true }).click();
    await page.getByRole('dialog', { name: 'KEY' }).getByText(/Why: Resume after restart/).waitFor();
    await page.getByRole('button', { name: 'Close detail' }).click();
    await page.locator('#workspace-switch').selectOption('two');
    await page.getByText('No journal entries to show', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
