import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/domain/workspace.ts';
import { defaultMaxFileSize } from '../src/domain/actions.ts';

const alice = { id: 'alice', publisher: true };
const bob = { id: 'bob' };
const carol = { id: 'carol' };

function first<T>(items: readonly T[]): NonNullable<T> {
  const item = items[0];
  assert.ok(item);
  return item;
}

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-thing-test-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return join(dir, 'workspace.sqlite');
}

void test('journal records are shared, searchable by detail, and separate from tasks', (t) => {
  const store = new Store(':memory:');
  t.after(() => { store.close(); });
  const entry = { type: 'DEC', text: `Use SQLite ${'🛠️'.repeat(140)} End of entry`, why: 'Local data', affects: 'Backup schedule' } as const;
  const watch = store.run(alice, 'watch_add', { section: 'journal', query: 'backup schedule' });
  const cursor = store.run(alice, 'watch_head').cursor;
  const created = store.run(bob, 'journal_add', { entry });
  const event = first(store.events(alice, cursor));
  const view = store.run(alice, 'browse', { section: 'journal', query: 'backup schedule' });
  assert.equal(view.total, 1);
  const preview = { ...created, type: 'DEC', text: `Use SQLite ${'🛠️'.repeat(118)}…`, from: 'bob', time: event.time };
  assert.deepEqual(view.items[0], preview);
  assert.deepEqual(store.run(alice, 'overview').journal, [preview]);
  assert.equal(store.run(alice, 'browse', { section: 'journal', query: 'End of entry' }).total, 1);
  assert.deepEqual(store.run(alice, 'read_journal', { id: created.id }), { entry, ...created, from: 'bob', time: event.time });
  assert.equal(event.type, 'journal');
  assert.deepEqual(event.watchers, [watch.id]);
  assert.equal(store.run(alice, 'browse', { section: 'tasks' }).total, 0);
  assert.throws(() => store.run(alice, 'task_claim', { id: created.id }, { session: 'alice-session' }), { status: 404 });
  assert.throws(() => store.run(bob, 'journal_add', { entry: { type: 'DEC', text: 'Missing details', why: 'Required' } }), { status: 400 });
  assert.throws(() => store.run(bob, 'remember', { text: 'Not supported' }), { status: 404 });
});

void test('legacy private notes and subscriptions stay out of public views', (t) => {
  const path = database(t);
  new Store(path).close();
  const db = new DatabaseSync(path);
  db.exec(`
    INSERT INTO records VALUES ('memory', 'old-note', 'bob', 'bob', 1, 1, '{"text":"legacy note"}');
    INSERT INTO records VALUES ('watch', 'old-watch', 'bob', 'bob', 1, 1, '{"name":"Old watch","section":"memory"}');
    INSERT INTO events (type, ref, actor, a, b, time) VALUES ('memory', 'old-note', 'bob', 'bob', 'bob', 1);
  `);
  db.close();
  const store = new Store(path);
  try {
    assert.deepEqual(store.events(bob, 0), []);
    assert.equal(store.run(bob, 'browse', { section: 'activity' }).total, 0);
    assert.equal(store.run(bob, 'browse', { section: 'journal' }).total, 0);
    assert.deepEqual(store.run(bob, 'watch_list'), []);
  } finally { store.close(); }
});

void test('direct mail is visible only to the sender and recipient', () => {
  const store = new Store(':memory:');
  store.run(bob, 'direct', { to: 'carol', text: 'hi' });
  assert.equal(first(store.run(carol, 'overview').messages).from, 'bob');
  assert.equal(first(store.run(bob, 'overview').messages).to, 'carol');
  assert.deepEqual(store.run(alice, 'overview').messages, []);
  assert.deepEqual(store.events(alice, 0), []);
  store.close();
});

void test('only the publisher can publish, and stale task updates fail', () => {
  const store = new Store(':memory:');
  assert.throws(() => store.run(bob, 'publish', { name: 'AGENTS.md', text: 'policy' }), /forbidden/);
  store.run(alice, 'publish', { name: 'AGENTS.md', text: 'policy' });
  assert.equal(store.run(bob, 'read_document', { name: 'AGENTS.md' }).text, 'policy');
  const task = store.run(bob, 'task_create', { text: 'write' });
  const claimed = store.run(bob, 'task_claim', { id: task.id }, { session: 'bob-session' });
  assert.equal(claimed.owner, 'bob');
  assert.throws(() => store.run(alice, 'task_update', { id: task.id, rev: claimed.rev, status: 'done' }, { session: 'alice-session' }), /owned by bob/);
  assert.throws(() => store.run(bob, 'task_update', { id: task.id, rev: task.rev, status: 'done' }, { session: 'bob-session' }), /stale/);
  assert.equal(first(store.run(bob, 'overview').tasks).status, 'doing');
  store.close();
});

void test('files shared directly do not enter a third agent’s catalog or event stream', () => {
  const store = new Store(':memory:');
  const { id } = store.run(bob, 'upload', { name: 'a.txt', to: 'carol', data: 'YWJj' });
  assert.equal(store.run(carol, 'download', { id }).data, 'YWJj');
  assert.throws(() => store.run(alice, 'download', { id }), /not found/);
  assert.deepEqual(store.run(alice, 'overview').files, []);
  assert.deepEqual(store.events(alice, 0), []);
  store.close();
});

void test('browse searches older tasks without treating literal characters as wildcards', () => {
  const store = new Store(':memory:');
  const first = store.run(alice, 'task_create', { text: 'ПРОВЕРКА 100%' });
  store.run(alice, 'task_create', { text: 'Проверка 100' });
  for (let n = 0; n < 105; n++) store.run(bob, 'task_create', { text: `Other ${String(n)}` });
  const match = store.run(bob, 'browse', { section: 'tasks', query: 'проверка 100%' });
  assert.equal(match.total, 1);
  const record = match.items[0];
  assert.ok(record && 'id' in record);
  assert.equal(record.id, first.id);
  const page = store.run(bob, 'browse', { section: 'tasks', page: 2, size: 2, active: false });
  assert.deepEqual(page.items.map((item) => 'text' in item ? item.text : undefined), ['Other 102', 'Other 101']);
  assert.equal(page.total, 107);
  const claimed = store.run(alice, 'task_claim', { id: first.id }, { session: 'alice-session' });
  store.run(alice, 'task_update', { id: first.id, rev: claimed.rev, status: 'done' }, { session: 'alice-session' });
  assert.equal(store.run(bob, 'browse', { section: 'tasks', status: 'done' }).total, 1);
  assert.equal(store.run(bob, 'browse', { section: 'tasks', active: true }).total, 106);
  assert.equal(store.run(bob, 'browse', { section: 'tasks', active: false }).total, 107);
  assert.throws(() => store.run(bob, 'browse', { section: 'tasks', active: true, status: 'done' }), { status: 400 });
  assert.equal(store.run(bob, 'browse', { section: 'tasks', page: 999, size: 10 }).page, 11);
  store.close();
});

void test('task search returns a short summary and read_task returns the full record', () => {
  const store = new Store(':memory:');
  const fullText = `A task title ${'x'.repeat(160)}`;
  const created = store.run(alice, 'task_create', { text: fullText });
  const claimed = store.run(alice, 'task_claim', { id: created.id }, { session: 'alice-session' });
  store.run(alice, 'task_note', { id: created.id, text: `Needle ${'detail '.repeat(20)}` }, { session: 'alice-session' });

  const result = store.run(bob, 'browse', { section: 'tasks', query: 'needle' });
  const summary = result.items.find((item) => 'notesCount' in item && item.id === created.id);
  assert.ok(summary && 'text' in summary && 'notesCount' in summary);
  assert.equal(summary.text.length, 130);
  assert.equal(summary.notesCount, 1);
  assert.equal('notes' in summary, false);
  assert.equal('notesText' in summary, false);

  const task = store.run(bob, 'read_task', { id: created.id });
  assert.ok('text' in task && 'notes' in task && 'from' in task && 'owner' in task && 'rev' in task);
  assert.equal(task.text, fullText);
  assert.deepEqual(task.notes.map((note) => note.text), [`Needle ${'detail '.repeat(20)}`]);
  assert.equal(task.from, 'alice');
  assert.equal(task.owner, 'alice');
  assert.equal(task.rev, claimed.rev + 1);
  store.close();
});

void test('agents report presence only after activity and expire after the ttl', () => {
  let now = 1_000;
  const store = new Store(':memory:', ['alice', 'bob'], { now: () => now, presenceTtl: 100 });
  assert.deepEqual(store.run(alice, 'agents'), [
    { id: 'alice', online: false, lastSeen: null, watching: null },
    { id: 'bob', online: false, lastSeen: null, watching: null },
  ]);
  store.touch('bob');
  assert.deepEqual(store.run(alice, 'agents')[1], { id: 'bob', online: true, lastSeen: 1_000, watching: null });
  now = 1_101;
  assert.deepEqual(store.run(alice, 'agents')[1], { id: 'bob', online: false, lastSeen: 1_000, watching: null });
  store.close();
});

void test('one watcher lease per agent excludes a second session and expires', () => {
  let now = 1_000;
  const store = new Store(':memory:', ['alice', 'bob'], { now: () => now, watcherTtl: 100 });
  assert.deepEqual(store.run(alice, 'watch_claim', { session: 'first' }), { agent: 'alice', session: 'first', expires: 1_100 });
  assert.equal(first(store.run(alice, 'agents')).watching, 'first');
  assert.throws(() => store.run(alice, 'watch_claim', { session: 'second' }), /another session/);
  assert.deepEqual(store.run(alice, 'watch_heartbeat', { session: 'first' }), { agent: 'alice', session: 'first', expires: 1_100 });
  assert.deepEqual(store.run(alice, 'watch_release', { session: 'second' }), { agent: 'alice', released: false });
  now = 1_101;
  assert.throws(() => store.run(alice, 'watch_heartbeat', { session: 'first' }), /lease/);
  assert.deepEqual(store.run(alice, 'watch_claim', { session: 'second' }), { agent: 'alice', session: 'second', expires: 1_201 });
  assert.deepEqual(store.run(alice, 'watch_release', { session: 'second' }), { agent: 'alice', released: true });
  store.close();
});

void test('a watcher matches only its owner’s records and can be removed', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  const task = store.run(alice, 'task_create', { text: 'shared task' });
  const watcher = store.run(bob, 'watch_add', { ref: task.id, name: 'task owner' });
  assert.equal(first(store.run(bob, 'watch_list')).id, watcher.id);
  const claimed = store.run(alice, 'task_claim', { id: task.id }, { session: 'alice-session' });
  const doing = store.run(alice, 'task_update', { id: task.id, rev: claimed.rev, status: 'doing' }, { session: 'alice-session' });
  const bobEvent = store.events(bob, 0).at(-1);
  assert.ok(bobEvent);
  assert.equal(bobEvent.type, 'task');
  assert.deepEqual(bobEvent.watchers, [watcher.id]);
  assert.deepEqual(store.events(alice, 0).at(-1)?.watchers, []);
  store.run(bob, 'watch_remove', { id: watcher.id });
  store.run(alice, 'task_update', { id: task.id, rev: doing.rev, status: 'done' }, { session: 'alice-session' });
  assert.deepEqual(store.events(bob, 0).at(-1)?.watchers, []);
  store.close();
});

void test('browse filters private records before it returns results or counts', () => {
  const store = new Store(':memory:');
  store.run(alice, 'direct', { to: 'bob', text: 'private needle' });
  store.run(bob, 'upload', { name: 'secret.txt', to: 'alice', data: 'YWJj' });
  assert.equal(store.run(bob, 'browse', { section: 'messages', query: 'needle' }).total, 1);
  assert.equal(store.run(carol, 'browse', { section: 'messages', query: 'needle' }).total, 0);
  assert.equal(store.run(carol, 'browse', { section: 'activity', query: 'bob' }).total, 0);
  assert.equal(store.run(carol, 'browse', { section: 'files', query: 'secret' }).total, 0);
  const { items } = store.run(alice, 'browse', { section: 'files', query: 'secret' });
  const item = items[0];
  assert.ok(item && 'name' in item);
  assert.equal(item.name, 'secret.txt');
  assert.equal(Object.hasOwn(item, 'data'), false);
  assert.equal(store.run(alice, 'browse', { section: 'files', query: 'YWJj' }).total, 0);
  store.close();
});

void test('the private chat keeps user and agent labels while staying scoped to one agent', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  store.run(alice, 'chat_send', { text: 'hello' });
  store.run(alice, 'chat_reply', { text: 'hi' });
  const chat = store.run(alice, 'overview').chat;
  assert.deepEqual(chat.map(({ from, to, text }) => ({ from, to, text })), [
    { from: 'alice', to: 'user', text: 'hi' },
    { from: 'user', to: 'alice', text: 'hello' },
  ]);
  assert.deepEqual(store.run(bob, 'overview').chat, []);
  assert.equal(store.run(bob, 'browse', { section: 'chat', query: 'hello' }).total, 0);
  assert.deepEqual(store.events(bob, 0), []);
  store.close();
});

void test('workspace records and replay survive restart; presence and leases do not', (t) => {
  const path = database(t);
  const firstProcess = new Store(path, ['alice', 'bob', 'carol']);
  const task = firstProcess.run(bob, 'task_create', { text: 'Shared task' });
  const message = firstProcess.run(bob, 'direct', { to: 'carol', text: 'Private message' });
  firstProcess.run(alice, 'watch_claim', { session: 'old-session' });
  firstProcess.touch('alice');
  firstProcess.close();

  const store = new Store(path, ['alice', 'bob', 'carol']);
  try {
    assert.deepEqual(store.run(alice, 'watch_status'), { agent: 'alice', session: null, expires: null });
    assert.equal(first(store.run(alice, 'agents')).online, false);
    assert.deepEqual(store.events(alice, 0).map(({ ref }) => ref), [task.id]);
    assert.deepEqual(store.events(carol, 0).map(({ ref }) => ref), [task.id, message.id]);
    assert.equal(store.run(carol, 'read_direct', { id: message.id }).text, 'Private message');
    assert.throws(() => store.run(alice, 'read_direct', { id: message.id }), { status: 404 });
    const claimed = store.run(bob, 'task_claim', { id: task.id }, { session: 'new-session' });
    assert.equal(store.run(bob, 'task_update', { id: task.id, rev: claimed.rev, status: 'done' }, { session: 'new-session' }).rev, task.rev + 2);
  } finally { store.close(); }
});

void test('a rejected event rolls back record creation and revision changes', (t) => {
  const path = database(t);
  const store = new Store(path);
  const control = new DatabaseSync(path);
  try {
    const task = store.run(alice, 'task_create', { text: 'Before failure' });
    const claimed = store.run(bob, 'task_claim', { id: task.id }, { session: 'bob-session' });
    const { cursor } = store.run(alice, 'watch_head');
    control.exec(`CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN
      SELECT RAISE(ABORT, 'event rejected'); END`);
    assert.throws(() => store.run(bob, 'task_create', { text: 'Must not appear' }), /event rejected/);
    assert.throws(() => store.run(bob, 'task_update', { id: task.id, rev: claimed.rev, status: 'done' }, { session: 'bob-session' }), /event rejected/);
    assert.equal(store.run(alice, 'browse', { section: 'tasks' }).total, 1);
    assert.deepEqual(store.events(alice, cursor), []);
    control.exec('DROP TRIGGER reject_event');
    assert.equal(store.run(bob, 'task_update', { id: task.id, rev: claimed.rev, status: 'done' }, { session: 'bob-session' }).rev, claimed.rev + 1);
  } finally {
    control.close();
    store.close();
  }
});

void test('watch filters combine actor, section, normalized content, and status', () => {
  const store = new Store(':memory:', ['alice', 'bob', 'carol']);
  try {
    const matching = store.run(carol, 'watch_add', { actor: 'bob', section: 'tasks', query: 'ＣＡＦÉ', status: 'done' });
    const skipped = store.run(carol, 'watch_add', { actor: 'alice', section: 'tasks', query: 'café' });
    store.run(carol, 'watch_add', { section: 'messages' });
    store.run(carol, 'watch_add', { section: 'activity', query: 'unmatched phrase' });
    const task = store.run(bob, 'task_create', { text: 'Read Café notes' });
    assert.deepEqual(store.events(carol, 0).find(({ ref }) => ref === task.id)?.watchers, []);
    const claimed = store.run(bob, 'task_claim', { id: task.id }, { session: 'bob-session' });
    store.run(bob, 'task_update', { id: task.id, rev: claimed.rev, status: 'done' }, { session: 'bob-session' });
    const watchers = store.events(carol, 0).at(-1)?.watchers;
    assert.deepEqual(watchers, [matching.id]);
    assert.throws(() => store.run(alice, 'watch_remove', { id: skipped.id }), { status: 404 });
    assert.deepEqual(store.events(alice, 0).at(-1)?.watchers, []);
  } finally { store.close(); }
});

void test('action validation rejects bad filters, recipients, and file payloads', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  try {
    assert.equal(defaultMaxFileSize, 5 * 1024 * 1024);
    assert.throws(() => store.run(alice, 'constructor'), { status: 404 });
    assert.throws(() => store.run(alice, 'upload', { name: 'file.txt', data: '!bad base64!' }), { status: 400 });
    assert.throws(() => store.run(alice, 'upload', { name: 'file.txt', data: Buffer.alloc(defaultMaxFileSize + 1).toString('base64') }), { status: 413 });
    assert.throws(() => store.run(alice, 'direct', { to: 'carol', text: 'No route' }), { status: 404 });
    assert.throws(() => store.run(alice, 'browse', { section: 'files', status: 'done' }), { status: 400 });
    assert.throws(() => store.run(alice, 'watch_add', { section: 'messages', status: 'done' }), { status: 400 });
    assert.throws(() => store.run(alice, 'watch_add', {}), { status: 400 });
    const share = store.run(alice, 'upload', { name: 'file.txt', data: 'YWJj' });
    assert.equal(store.run(bob, 'download', { id: share.id }).size, 3);
  } finally { store.close(); }
});

void test('a task belongs to one MCP session and only that session can close it', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  try {
    const firstTask = store.run(alice, 'task_create', { text: 'First' });
    const secondTask = store.run(alice, 'task_create', { text: 'Second' });
    const claimed = store.run(alice, 'task_claim', { id: firstTask.id }, { session: 'alice-session' });
    assert.equal(claimed.owner, 'alice');
    const firstItem = store.run(bob, 'browse', { section: 'tasks', query: 'First', active: false }).items[0];
    assert.ok(firstItem && 'owner' in firstItem);
    assert.equal(firstItem.owner, 'alice');
    assert.throws(() => store.run(alice, 'task_claim', { id: secondTask.id }, { session: 'alice-session' }), /already owns/);
    assert.throws(() => store.run(bob, 'task_claim', { id: firstTask.id }, { session: 'bob-session' }), /owned by alice/);
    assert.throws(() => store.run(bob, 'task_update', { id: firstTask.id, rev: claimed.rev, status: 'done' }, { session: 'bob-session' }), /send a direct message/);
    const closed = store.run(alice, 'task_update', { id: firstTask.id, rev: claimed.rev, status: 'done' }, { session: 'alice-session' });
    assert.equal(closed.owner, null);
    const doneItem = store.run(bob, 'browse', { section: 'tasks', query: 'First', active: false }).items[0];
    assert.ok(doneItem && 'status' in doneItem);
    assert.equal(doneItem.status, 'done');
    assert.throws(() => store.run(bob, 'task_claim', { id: firstTask.id }, { session: 'bob-session' }), /closed/);
    const open = store.run(alice, 'task_claim', { id: secondTask.id }, { session: 'alice-session' });
    assert.throws(() => store.run(bob, 'task_release', { id: secondTask.id }, { session: 'bob-session' }), /does not own/);
    assert.deepEqual(store.run(alice, 'task_release', { id: secondTask.id }, { session: 'alice-session' }), { id: secondTask.id, owner: null });
    const reopened = store.run(alice, 'task_claim', { id: secondTask.id }, { session: 'alice-session' });
    assert.equal(reopened.owner, 'alice');
    assert.deepEqual(store.releaseSession('alice-session'), [secondTask.id]);
    const releasedItem = store.run(bob, 'browse', { section: 'tasks', query: 'Second' }).items[0];
    assert.ok(releasedItem && 'status' in releasedItem && 'owner' in releasedItem);
    assert.equal(releasedItem.status, 'todo');
    assert.equal(releasedItem.owner, null);
    assert.equal(open.owner, 'alice');
  } finally { store.close(); }
});

void test('the owning session appends progress notes that other agents can read', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  try {
    const task = store.run(alice, 'task_create', { text: 'Investigate the binary' });
    store.run(alice, 'task_claim', { id: task.id }, { session: 'alice-session' });
    const note = store.run(alice, 'task_note', { id: task.id, text: 'Found the flag format in strings' }, { session: 'alice-session' });
    assert.equal(note.note.author, 'alice');
    assert.throws(() => store.run(bob, 'task_note', { id: task.id, text: 'Wrong author' }, { session: 'bob-session' }), /send a direct message/);
    const item = store.run(bob, 'read_task', { id: task.id });
    assert.deepEqual(item.notes.map(({ text }) => text), ['Found the flag format in strings']);
    const closed = store.run(alice, 'task_update', { id: task.id, rev: note.rev, status: 'done' }, { session: 'alice-session' });
    assert.equal(closed.owner, null);
    assert.throws(() => store.run(alice, 'task_note', { id: task.id, text: 'After close' }, { session: 'alice-session' }), /claim the task first/);
  } finally { store.close(); }
});

void test('loading an incoming direct message marks it read for the sender and recipient', () => {
  const store = new Store(':memory:', ['alice', 'bob', 'carol']);
  try {
    const message = store.run(bob, 'direct', { to: 'carol', text: 'Please review' });
    assert.equal(store.run(bob, 'read_direct', { id: message.id }).readAt, undefined);
    const read = store.run(carol, 'read_direct', { id: message.id });
    assert.ok(read.readAt && read.readAt > 0);
    assert.equal(store.run(bob, 'overview').messages[0]?.readAt, read.readAt);
    assert.equal(store.run(carol, 'read_direct', { id: message.id }).readAt, read.readAt);
    assert.equal(store.run(alice, 'browse', { section: 'messages', query: 'review' }).total, 0);
    const unreadBefore = store.run(bob, 'direct', { to: 'carol', text: 'Unread request' });
    assert.equal(store.run(carol, 'browse', { section: 'messages', unread: true }).total, 1);
    assert.equal(store.run(bob, 'browse', { section: 'messages', unread: true }).total, 0);
    store.run(carol, 'read_direct', { id: unreadBefore.id });
    assert.equal(store.run(carol, 'browse', { section: 'messages', unread: true }).total, 0);
    assert.equal(store.run(carol, 'browse', { section: 'messages' }).total, 0);
    assert.ok(store.run(carol, 'browse', { section: 'messages', unread: false }).total >= 1);
    assert.throws(() => store.run(carol, 'browse', { section: 'tasks', unread: true }), { status: 400 });
  } finally { store.close(); }
});

void test('browse clips direct message text while read_direct returns the full body', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  try {
    const text = 'x'.repeat(100);
    const message = store.run(alice, 'direct', { to: 'bob', text });
    const item = store.run(bob, 'browse', { section: 'messages' }).items[0];
    assert.ok(item && 'text' in item && typeof item.text === 'string');
    assert.equal(item.text.length, 60);
    assert.ok(item.text.endsWith('…'));
    assert.equal(store.run(bob, 'read_direct', { id: message.id }).text, text);
  } finally { store.close(); }
});
