interface ChildChunk {
  stream: 'stdout' | 'stderr';
  text: string;
}

export interface ClaudeHost {
  process: {
    hookEnv(): Promise<Record<string, string>>;
    spawn(request: { argv: readonly string[] }): AsyncIterable<ChildChunk>;
  };
  prompt: { submit(input: { text: string }): Promise<{ drop?: string }> };
  ui: { status(text: string): void };
}

export type Start = <Input, Output>($: ClaudeHost, event: Input, next: (event: Input) => Promise<Output>) => Promise<Output>;

async function watch($: ClaudeHost): Promise<void> {
  const { CLAUDE_PLUGIN_ROOT: root } = await $.process.hookEnv();
  if (!root) throw new Error('Claude Code did not provide the plugin root');
  const child = $.process.spawn({ argv: ['node', `${root}/watch.mjs`] });
  let pending = '';
  for await (const { stream, text } of child) {
    if (stream !== 'stdout') continue;
    const lines = (pending + text).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      const notification: unknown = JSON.parse(line);
      if (typeof notification !== 'string' || !notification) throw new Error('Invalid watcher output');
      if ((await $.prompt.submit({ text: notification })).drop) {
        $.ui.status('MCP Thing notification was not delivered');
      }
    }
  }
  $.ui.status('MCP Thing watcher stopped');
}

export function register(on: (event: 'session.start', hook: Start) => void): void {
  on('session.start', async ($, event, next) => {
    const started = await next(event);
    void watch($).catch(() => { $.ui.status('MCP Thing watcher failed'); });
    return started;
  });
}
