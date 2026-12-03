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
