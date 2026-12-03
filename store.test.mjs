import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from './store.mjs';

const alice = { id: 'alice', admin: true };
const bob = { id: 'bob' };
const carol = { id: 'carol' };

test('only the author sees private memory, even from the admin view and event stream', () => {
  const store = new Store(':memory:');
  store.run(bob, 'remember', { text: 'private' });
  assert.equal(store.run(bob, 'overview').memory[0].text, 'private');
  assert.deepEqual(store.run(alice, 'overview').memory, []);
  assert.deepEqual(store.events(alice, 0), []);
  assert.equal(store.events(bob, 0)[0].type, 'memory');
  store.close();
});

test('direct mail is visible only to the sender and recipient', () => {
  const store = new Store(':memory:');
  store.run(bob, 'direct', { to: 'carol', text: 'hi' });
  assert.equal(store.run(carol, 'overview').messages[0].from, 'bob');
  assert.equal(store.run(bob, 'overview').messages[0].to, 'carol');
  assert.deepEqual(store.run(alice, 'overview').messages, []);
  assert.deepEqual(store.events(alice, 0), []);
  store.close();
});

test('only the admin can publish, and stale task updates fail', () => {
  const store = new Store(':memory:');
  assert.throws(() => store.run(bob, 'publish', { name: 'AGENTS.md', text: 'policy' }), /forbidden/);
  store.run(alice, 'publish', { name: 'AGENTS.md', text: 'policy' });
  assert.equal(store.run(bob, 'read_document', { name: 'AGENTS.md' }).text, 'policy');
  const task = store.run(bob, 'task_create', { text: 'write' });
  store.run(alice, 'task_update', { id: task.id, rev: task.rev, status: 'doing' });
  assert.throws(() => store.run(bob, 'task_update', { id: task.id, rev: task.rev, status: 'done' }), /stale/);
  assert.equal(store.run(bob, 'overview').tasks[0].status, 'doing');
  store.close();
});

test('files shared directly do not enter a third agent’s catalog or event stream', () => {
  const store = new Store(':memory:');
  const { id } = store.run(bob, 'upload', { name: 'a.txt', to: 'carol', data: 'YWJj' });
  assert.equal(store.run(carol, 'download', { id }).data, 'YWJj');
  assert.throws(() => store.run(alice, 'download', { id }), /not found/);
  assert.deepEqual(store.run(alice, 'overview').files, []);
  assert.deepEqual(store.events(alice, 0), []);
  store.close();
});

test('browse searches older tasks without treating literal characters as wildcards', () => {
  const store = new Store(':memory:');
  const first = store.run(alice, 'task_create', { text: 'ПРОВЕРКА 100%' });
  store.run(alice, 'task_create', { text: 'Проверка 100' });
  for (let n = 0; n < 105; n++) store.run(bob, 'task_create', { text: `Other ${n}` });
  const match = store.run(bob, 'browse', { section: 'tasks', query: 'проверка 100%' });
  assert.equal(match.total, 1);
  assert.equal(match.items[0].id, first.id);
  const page = store.run(bob, 'browse', { section: 'tasks', page: 2, size: 2 });
  assert.deepEqual(page.items.map(({ text }) => text), ['Other 102', 'Other 101']);
  assert.equal(page.total, 107);
  store.run(alice, 'task_update', { ...first, status: 'done' });
  assert.equal(store.run(bob, 'browse', { section: 'tasks', status: 'done' }).total, 1);
  assert.equal(store.run(bob, 'browse', { section: 'tasks', page: 999, size: 10 }).page, 11);
  store.close();
});

test('agents report presence only after activity and expire after the ttl', () => {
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

test('one watcher lease per agent excludes a second session and expires', () => {
  let now = 1_000;
  const store = new Store(':memory:', ['alice', 'bob'], { now: () => now, watcherTtl: 100 });
  assert.deepEqual(store.run(alice, 'watch_claim', { session: 'first' }), { agent: 'alice', session: 'first', expires: 1_100 });
  assert.equal(store.run(alice, 'agents')[0].watching, 'first');
  assert.throws(() => store.run(alice, 'watch_claim', { session: 'second' }), /another session/);
  assert.deepEqual(store.run(alice, 'watch_heartbeat', { session: 'first' }), { agent: 'alice', session: 'first', expires: 1_100 });
  assert.deepEqual(store.run(alice, 'watch_release', { session: 'second' }), { agent: 'alice', released: false });
  now = 1_101;
  assert.deepEqual(store.run(alice, 'watch_claim', { session: 'second' }), { agent: 'alice', session: 'second', expires: 1_201 });
  assert.deepEqual(store.run(alice, 'watch_release', { session: 'second' }), { agent: 'alice', released: true });
  store.close();
});

test('a watcher matches only its owner’s records and can be removed', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  const task = store.run(alice, 'task_create', { text: 'shared task' });
  const watcher = store.run(bob, 'watch_add', { ref: task.id, name: 'task owner' });
  assert.equal(store.run(bob, 'watch_list')[0].id, watcher.id);
  store.run(alice, 'task_update', { id: task.id, rev: task.rev, status: 'doing' });
  const bobEvent = store.events(bob, 0).at(-1);
  assert.equal(bobEvent.type, 'task');
  assert.deepEqual(bobEvent.watchers, [watcher.id]);
  assert.deepEqual(store.events(alice, 0).at(-1).watchers, []);
  store.run(bob, 'watch_remove', { id: watcher.id });
  store.run(alice, 'task_update', { id: task.id, rev: task.rev + 1, status: 'done' });
  assert.deepEqual(store.events(bob, 0).at(-1).watchers, []);
  store.close();
});

test('only the sender can edit a direct message, and a stale revision is refused', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  const message = store.run(alice, 'direct', { to: 'bob', text: 'first' });
  const edited = store.run(alice, 'edit_direct', { id: message.id, rev: message.rev, text: 'second' });
  assert.equal(edited.rev, 2);
  assert.equal(store.run(bob, 'read_direct', { id: message.id }).text, 'second');
  assert.equal(store.run(bob, 'read_direct', { id: message.id }).editedAt > 0, true);
  assert.throws(() => store.run(bob, 'edit_direct', { id: message.id, rev: message.rev, text: 'third' }), /forbidden/);
  assert.throws(() => store.run(alice, 'edit_direct', { id: message.id, rev: message.rev, text: 'third' }), /stale/);
  store.close();
});

test('browse filters private records before it returns results or counts', () => {
  const store = new Store(':memory:');
  store.run(alice, 'direct', { to: 'bob', text: 'private needle' });
  store.run(bob, 'remember', { text: 'private needle' });
  store.run(bob, 'upload', { name: 'secret.txt', to: 'alice', data: 'YWJj' });
  assert.equal(store.run(bob, 'browse', { section: 'messages', query: 'needle' }).total, 1);
  assert.equal(store.run(carol, 'browse', { section: 'messages', query: 'needle' }).total, 0);
  assert.equal(store.run(alice, 'browse', { section: 'memory', query: 'needle' }).total, 0);
  assert.equal(store.run(carol, 'browse', { section: 'activity', query: 'bob' }).total, 0);
  assert.equal(store.run(carol, 'browse', { section: 'files', query: 'secret' }).total, 0);
  const { items } = store.run(alice, 'browse', { section: 'files', query: 'secret' });
  assert.equal(items[0].name, 'secret.txt');
  assert.equal(items[0].data, undefined);
  assert.equal(store.run(alice, 'browse', { section: 'files', query: 'YWJj' }).total, 0);
  store.close();
});

test('the private chat keeps user and agent labels while staying scoped to one agent', () => {
  const store = new Store(':memory:', ['alice', 'bob']);
  const sent = store.run(alice, 'chat_send', { text: 'hello' });
  const reply = store.run(alice, 'chat_reply', { text: 'hi' });
  const chat = store.run(alice, 'overview').chat;
  assert.deepEqual(chat.map(({ from, to, text }) => ({ from, to, text })), [
    { from: 'alice', to: 'user', text: 'hi' },
    { from: 'user', to: 'alice', text: 'hello' },
  ]);
  assert.deepEqual(store.run(bob, 'overview').chat, []);
  const edited = store.run(alice, 'edit_chat', { id: sent.id, rev: 1, text: 'hello again' });
  assert.equal(edited.rev, 2);
  assert.equal(store.run(alice, 'overview').chat.find(({ id }) => id === sent.id).text, 'hello again');
  assert.throws(() => store.run(alice, 'edit_chat', { id: reply.id, rev: reply.rev, text: 'no' }), /only user/);
  store.close();
});
