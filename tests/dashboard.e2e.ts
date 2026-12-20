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
  await createClient(origin, bob, 'default').action('direct', { to: 'alice', text: 'Read direct message' });

  const executablePath = process.env.CHROMIUM_BIN;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (error) => { errors.push(error.message); });
    await page.goto(origin);
    const themeTrigger = page.getByRole('button', { name: 'Theme: System' });
    const lightButton = page.getByRole('button', { name: 'Theme: Light' });
    const darkButton = page.getByRole('button', { name: 'Theme: Dark' });
    const lightSurface = await page.locator('html').evaluate((element) => getComputedStyle(element).backgroundColor);
    await themeTrigger.click();
    await lightButton.waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    assert.equal(await page.getByRole('group', { name: 'Theme options' }).count(), 0);
    await lightButton.press('Enter');
    await darkButton.waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    const darkSurface = await page.locator('html').evaluate((element) => getComputedStyle(element).backgroundColor);
    assert.notEqual(darkSurface, lightSurface);
    await page.reload();
    await darkButton.click();
    await themeTrigger.waitFor();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.getByLabel('Agent token').fill(alice);
    await page.getByRole('button', { name: 'Connect to workspace' }).click();
    const results = page.getByRole('list', { name: 'Results' });
    const openTask = results.getByText('Another task', { exact: true });
    const completedTask = results.getByText(completedText, { exact: true });
    const statusFilter = page.getByRole('combobox', { name: 'Task status' });
    await openTask.waitFor();
    const sidebar = page.getByRole('complementary');
    const agent = sidebar.getByText('alice', { exact: true });
    await agent.waitFor();
    const sidebarBox = await sidebar.boundingBox();
    const agentBox = await agent.boundingBox();
    assert.ok(sidebarBox && agentBox && sidebarBox.y + sidebarBox.height - agentBox.y - agentBox.height < 50);
    await themeTrigger.click();
    await lightButton.waitFor();
    assert.equal(await completedTask.count(), 0);
    await statusFilter.selectOption({ label: 'Done' });
    await completedTask.waitFor();
    assert.equal(await openTask.count(), 0);
    await statusFilter.selectOption({ label: 'All statuses' });
    await openTask.waitFor();
    assert.equal(await completedTask.count(), 1);
    const detail = page.getByRole('region', { name: 'Selected task' });
    const longTask = results.getByRole('button', { name: /Long task title/ });
    await longTask.click();
    await detail.getByText(fullTaskText, { exact: true }).waitFor();
    assert.equal(await longTask.getAttribute('aria-current'), 'true');
    const listBox = await results.boundingBox();
    const detailBox = await detail.boundingBox();
    assert.ok(listBox && detailBox && detailBox.x >= listBox.x + listBox.width - 1);
    await page.setViewportSize({ width: 390, height: 844 });
    await results.getByRole('button', { name: /Another task/ }).click();
    await detail.getByRole('heading', { name: 'Another task' }).waitFor();
    const narrowList = await results.boundingBox();
    const narrowDetail = await detail.boundingBox();
    assert.ok(narrowList && narrowDetail && narrowDetail.y >= narrowList.y + narrowList.height);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.getByRole('searchbox').fill('needle');
    await openTask.waitFor({ state: 'detached' });
    await detail.getByRole('heading', { name: 'Filter needle' }).waitFor();

    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('Hello from the user');
    assert.equal(await page.getByRole('dialog').count(), 0);
    await composer.press('Shift+Enter');
    assert.equal(await composer.inputValue(), 'Hello from the user\n');
    assert.equal(await results.getByText('Hello from the user', { exact: true }).count(), 0);
    await composer.press('Enter');
    await results.getByText('Hello from the user', { exact: true }).waitFor();
    assert.equal(await composer.inputValue(), '');
    await page.getByText('You', { exact: true }).waitFor();
    await client.action('chat_reply', { text: '<em>Agent reply as plain text</em>' });
    await page.getByText('<em>Agent reply as plain text</em>', { exact: true }).waitFor();
    const posts = page.getByRole('list', { name: 'Results' }).getByRole('listitem');
    assert.match(await posts.first().innerText(), /Hello from the user/);
    assert.match(await posts.last().innerText(), /Agent reply as plain text/);
    assert.equal(await page.getByText('Other private thread', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Edit', exact: true }).count(), 0);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('link', { name: 'Direct messages', exact: true }).click();
    const message = results.getByRole('button', { name: /Read direct message/ });
    await message.getByText('Unread', { exact: true }).waitFor();
    const messagePreview = page.getByRole('region', { name: 'Selected direct message' });
    await messagePreview.getByRole('heading', { name: 'No message selected' }).waitFor();
    await message.click();
    await messagePreview.getByText('Read direct message', { exact: true }).waitFor();
    await message.getByText('Read', { exact: true }).waitFor();
    assert.equal(await message.getAttribute('aria-current'), 'true');
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await composer.isVisible(), false);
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
    await page.getByLabel('Agent token').fill(alice);
    await page.getByRole('button', { name: 'Connect to workspace' }).click();
    await page.locator('#workspace-dialog').waitFor();
    assert.deepEqual(await page.locator('#workspace-choice option').evaluateAll((options) => options.map((option) => option.textContent)), ['one', 'two']);
    await page.locator('#workspace-choice').selectOption('two');
    await page.getByRole('button', { name: 'Open workspace' }).click();
    const taskPreview = page.getByRole('region', { name: 'Selected task' });
    await taskPreview.getByRole('heading', { name: 'Task in two' }).waitFor();
    assert.equal(await page.getByText('Task in one', { exact: true }).count(), 0);
    await page.locator('#workspace-switch').selectOption('one');
    await taskPreview.getByRole('heading', { name: 'Task in one' }).waitFor();
    assert.equal(await page.getByText('Task in two', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('link', { name: 'Private memory' }).count(), 0);
    const journal = page.getByRole('link', { name: 'Journal', exact: true });
    await journal.click();
    const journalPreview = page.getByRole('region', { name: 'Selected journal entry' });
    await journalPreview.getByRole('heading', { name: 'Keep the state file' }).waitFor();
    await page.getByRole('searchbox').fill('resume after restart');
    await page.getByRole('list', { name: 'Results' }).getByRole('button', { name: /Keep the state file/ }).click();
    await journalPreview.getByText('Resume after restart', { exact: true }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    await page.locator('#workspace-switch').selectOption('two');
    await page.getByText('No journal entries to show', { exact: true }).waitFor();
    await journalPreview.getByRole('heading', { name: 'No journal entry selected' }).waitFor();
    assert.equal(await journalPreview.getByText('Resume after restart', { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
