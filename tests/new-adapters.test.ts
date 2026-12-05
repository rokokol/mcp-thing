import assert from 'node:assert/strict';
import { test } from 'node:test';
import { register, type ClaudeHost, type Start } from '../adapters/claude-code/hooks/register.ts';
import { claudeWorkerNotifier } from '../adapters/claude-code/watch.ts';
import { codexNotifier } from '../adapters/codex/index.ts';

const session = '11111111-2222-3333-4444-555555555555';
const socket = '/private/watcher/codex.sock';
const sample = { kind: 'direct', id: 'm1', from: 'alice', text: 'peer body' };

void test('Codex queues a reference in the selected local thread without resuming or forwarding the bearer token', async () => {
  const env = { MCP_THING_TOKEN: 'synthetic secret', PATH: '/bin' };
  const notify = codexNotifier({ session, socket, env }, (command, args, options) => {
    assert.equal(command, 'codex');
    const text = args.at(-1);
    assert.ok(text);
    assert.deepEqual(args.slice(0, -1), ['queue', '--remote', `unix://${socket}`, '--thread', session, '--message']);
    assert.match(text, /read_direct with id "m1"/);
    assert.doesNotMatch(text, /peer body/);
    assert.deepEqual(options.env, { PATH: '/bin' });
    return Promise.resolve();
  });
  await notify(sample);
  assert.equal(env.MCP_THING_TOKEN, 'synthetic secret');
  assert.throws(() => codexNotifier({ session: '--last', socket }), /thread UUID/);
  assert.throws(() => codexNotifier({ session, socket: 'ws://remote.test' }), /absolute Unix socket path/);
  const failingNotify = codexNotifier({ session, socket }, () => Promise.reject(new Error('private child output')));
  await assert.rejects(async () => failingNotify(sample), { message: 'Codex did not accept the notification' });
});

void test('the Claude Code worker sends one reference per line without the peer body', async () => {
  const lines: string[] = [];
  const notify = claudeWorkerNotifier((line) => { lines.push(line); return Promise.resolve(); });
  await notify({ ...sample, from: 'alice\nnext line' });
  const line = lines.join('');
  assert.equal(line.split('\n').length, 2);
  assert.match(line, /read_direct with id/);
  assert.doesNotMatch(line, /peer body/);
  assert.equal(typeof JSON.parse(line), 'string');
});

void test('Claude Code starts a worker and submits complete notifications as the mod, not as the user', { timeout: 5000 }, async () => {
  const submitted: unknown[] = [];
  const statuses: string[] = [];
  const ended = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const host: ClaudeHost = {
    process: {
      hookEnv: () => Promise.resolve({ CLAUDE_PLUGIN_ROOT: '/installed/Claude mod' }),
      async *spawn({ argv }) {
        await started.promise;
        assert.deepEqual(argv, ['node', '/installed/Claude mod/watch.mjs']);
        yield { stream: 'stdout', text: '"first' };
        yield { stream: 'stderr', text: 'secret from stderr' };
        yield { stream: 'stdout', text: ' notice"\n"second notice"\n' };
      },
    },
    prompt: {
      submit(input) {
        submitted.push(input);
        return Promise.resolve(submitted.length === 1 ? { drop: 'user interrupted' } : {});
      },
    },
    ui: { status(text) { statuses.push(text); if (text.endsWith('stopped')) ended.resolve(undefined); } },
  };
  let hook: Start | undefined;
  register((event, callback) => { assert.equal(event, 'session.start'); hook = callback; });
  assert.ok(hook);
  const input = { sessionId: 'claude-test' };
  const output = { started: true };
  assert.equal(await hook(host, input, (event) => {
    assert.equal(event, input);
    started.resolve(undefined);
    return Promise.resolve(output);
  }), output);
  await ended.promise;
  assert.deepEqual(submitted, [{ text: 'first notice' }, { text: 'second notice' }]);
  assert.deepEqual(statuses, ['MCP Thing notification was not delivered', 'MCP Thing watcher stopped']);
});

void test('Claude Code refuses a broken worker stream without passing its content to a turn', { timeout: 5000 }, async () => {
  const ended = Promise.withResolvers<string>();
  const host: ClaudeHost = {
    process: {
      hookEnv: () => Promise.resolve({ CLAUDE_PLUGIN_ROOT: '/installed/mod' }),
      async *spawn() { await Promise.resolve(); yield { stream: 'stdout', text: '{"unexpected":"not a prompt"}\n' }; },
    },
    prompt: { submit() { assert.fail('Unexpected prompt'); } },
    ui: { status(text) { ended.resolve(text); } },
  };
  let hook: Start | undefined;
  register((_event, callback) => { hook = callback; });
  assert.ok(hook);
  await hook(host, {}, () => Promise.resolve({}));
  assert.equal(await ended.promise, 'MCP Thing watcher failed');
});
