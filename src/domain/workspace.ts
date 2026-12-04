import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { SqliteWorkspace, fold, type EventRow, type RecordKind, type RecordRow } from '../storage/sqlite.ts';
import { actions, defaultMaxFileSize, eventSections, Fault, journalEntry, type Action, type Input, type User } from './actions.ts';
import { Presence, type ClockOptions } from './presence.ts';

const noteBody = z.object({ text: z.string(), author: z.string(), time: z.number() });
const summary = z.object({
  text: z.string().optional(), size: z.number().optional(),
  notes: z.array(noteBody).optional(), notesText: z.string().optional(),
  editedAt: z.number().optional(), readAt: z.number().optional(), ...actions.watch_add[1],
});
const chatBody = summary.extend({ from: z.string(), to: z.string(), text: z.string() });
const messageBody = summary.pick({ editedAt: true, readAt: true }).extend({ text: z.string() });
const taskBody = summary.extend({ notes: z.array(noteBody).max(100).default([]), notesText: z.string().default('') });
const watcherBody = z.object({ ...actions.watch_add[1], name: z.string() });
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function clipText(text: string, limit: number) {
  const chars = Array.from(segmenter.segment(text), ({ segment }) => segment);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : text;
}
function clipMessage(text: string) {
  return clipText(text, 60);
}
type Watcher = z.output<typeof watcherBody> & { id: string; time: number };

interface Claim { session: string; agent: string }
export interface RunContext { session?: string }
export interface StoreOptions extends ClockOptions { maxFileSize?: number }

function decode<T extends z.ZodType>(schema: T, body: string): z.output<T> {
  const value: unknown = JSON.parse(body);
  return schema.parse(value);
}

function journalItem({ body, a, id, rev, time }: RecordRow) {
  return { id, rev, time, from: a, entry: decode(journalEntry, body) };
}

function journalPreview(row: RecordRow) {
  const { entry, ...metadata } = journalItem(row);
  return { ...metadata, type: entry.type, text: clipText(entry.text, 130) };
}

function recordItem(kind: RecordKind, { body, a, b, ...row }: RecordRow) {
  if (kind === 'chat') return { ...row, ...decode(chatBody, body) };
  const parsed = decode(summary, body);
  if (kind === 'document') delete parsed.text;
  return { ...row, ...parsed, from: a, to: b };
}

function command<S extends z.ZodRawShape, R>(shape: S, execute: (user: User, args: z.output<z.ZodObject<S>>, context: RunContext) => R) {
  const schema = z.strictObject(shape);
  return (user: User, args: unknown, context: RunContext = {}): R => {
    const result = schema.safeParse(args);
    if (!result.success) throw new Fault('invalid arguments');
    return execute(user, result.data, context);
  };
}

export class Store extends EventEmitter<{ change: [] }> {
  readonly #db: SqliteWorkspace;
  readonly #presence: Presence;
  readonly #agents: readonly string[];
  readonly #now: () => number;
  readonly #maxFileSize: number;
  readonly #claims = new Map<string, Claim>();

  constructor(path: string, agents: readonly string[] = [], options: StoreOptions = {}) {
    super();
    this.setMaxListeners(0);
    this.#agents = agents;
    this.#now = options.now ?? Date.now;
    this.#maxFileSize = options.maxFileSize ?? defaultMaxFileSize;
    this.#presence = new Presence(options);
    this.#db = new SqliteWorkspace(path);
    this.#db.resetDoing();
  }

  close() { this.#db.close(); }
  touch(id: string) { this.#presence.touch(id); }

  #visible(user: User, kind: RecordKind) {
    return this.#db.visible(user.id, kind, 100).map((row) => this.#decorate(kind, recordItem(kind, row)));
  }

  #decorate<T extends { id: string }>(kind: RecordKind, item: T) {
    return kind === 'task' ? { ...item, owner: this.#claims.get(item.id)?.agent ?? null } : item;
  }

  #session(context: RunContext) {
    if (!context.session) throw new Fault('this action needs an MCP session', 403);
    return context.session;
  }

  releaseSession(session: string) {
    const released: string[] = [];
    for (const [id, claim] of [...this.#claims]) if (claim.session === session) {
      this.#release(id, claim);
      released.push(id);
    }
    return released;
  }

  #release(id: string, claim: Claim) {
    const current = this.#db.lookup(claim.agent, 'task', id);
    if (!current) { this.#claims.delete(id); return; }
    const { text, notes, notesText } = decode(taskBody, current.body);
    this.#put({ id: claim.agent }, 'task', id, { text, status: 'todo', notes, notesText }, null, current.rev + 1, claim.agent);
    this.#claims.delete(id);
  }

  #watchers(user: User) {
    return this.#db.visible(user.id, 'watch', 200).map(({ id, time, body }) => ({ id, time, ...decode(watcherBody, body) }));
  }

  #matchingWatchers(user: User, event: EventRow, watchers: readonly Watcher[]) {
    const recordSection = event.type === 'watch' ? undefined : eventSections[event.type];
    let row: RecordRow | undefined;
    let fetched = false;
    const read = () => {
      if (!fetched) {
        row = this.#db.lookup(user.id, event.type, event.ref);
        fetched = true;
      }
      return row && recordItem(event.type, row);
    };
    return watchers.filter((watcher) => {
      if (watcher.section && watcher.section !== 'activity' && watcher.section !== recordSection) return false;
      if (watcher.ref && watcher.ref !== event.ref) return false;
      if (watcher.actor && watcher.actor !== event.actor) return false;
      if (watcher.status && (event.type !== 'task' || read()?.status !== watcher.status)) return false;
      if (watcher.query) {
        const item = recordSection ? read() : undefined;
        if (recordSection && !item) return false;
        const fields = event.type === 'journal' && row ? Object.values(journalItem(row).entry) : [item?.text, item?.name, item?.to];
        const record = [item?.from, ...fields].filter(Boolean).join(' ');
        const haystack = [event.type, event.actor, event.ref, record].join(' ');
        if (!fold(haystack).includes(fold(watcher.query))) return false;
      }
      return Object.values({ section: watcher.section, ref: watcher.ref, query: watcher.query, status: watcher.status, actor: watcher.actor }).some(Boolean);
    }).map(({ id }) => id);
  }

  listDocuments(user: User) { return this.#visible(user, 'document'); }

  events(user: User, after: number, descending = false) {
    const rows = this.#db.events(user.id, after, descending);
    if (rows.length === 0) return [];
    const watchers = this.#watchers(user);
    return rows.map((event) => ({ ...event, watchers: this.#matchingWatchers(user, event, watchers) }));
  }

  #readDirect(user: User, key: string) {
    const current = this.#lookup(user, 'direct', key);
    const body = decode(messageBody, current.body);
    if (current.b !== user.id) return { id: key, rev: current.rev, ...body, from: current.a, to: current.b };
    const readAt = body.readAt ?? this.#now();
    if (!body.readAt) this.#put(user, 'direct', key, { ...body, readAt }, current.b, current.rev + 1);
    return { id: key, rev: body.readAt ? current.rev : current.rev + 1, ...body, readAt, from: current.a, to: current.b };
  }

  #lookup(user: User, kind: RecordKind, key: string) {
    const row = this.#db.lookup(user.id, kind, key);
    if (!row) throw new Fault('not found', 404);
    return row;
  }

  #put(user: User, kind: RecordKind, key: string, body: object, to: string | null = null, rev = 1, actor = user.id) {
    this.#db.put(user.id, kind, key, body, to, rev, actor, this.#now());
    this.emit('change');
    return { id: key, rev };
  }

  #recipient(to: string | undefined) {
    if (to && this.#agents.length && !this.#agents.includes(to)) throw new Fault('unknown recipient', 404);
    return to ?? null;
  }

  readonly handlers = {
    agents: command(actions.agents[1], () => this.#presence.list(this.#agents)),
    browse: command(actions.browse[1], (user, input) => {
      const { result, ...view } = this.#db.browse(user.id, input);
      if (result.kind === null) return { ...view, items: result.rows };
      const { kind } = result;
      return { ...view, items: result.rows.map((row) => {
        if (kind === 'journal') return journalPreview(row);
        const item = this.#decorate(kind, recordItem(kind, row));
        if (kind === 'direct') return { ...item, text: clipMessage(item.text ?? '') };
        if (kind === 'task' && 'text' in item && typeof item.text === 'string') {
          const summary = { ...item };
          let notesCount = 0;
          if ('notes' in summary) {
            if (Array.isArray(summary.notes)) notesCount = summary.notes.length;
            delete summary.notes;
          }
          if ('notesText' in summary) delete summary.notesText;
          return { ...summary, text: clipText(item.text, 130), notesCount };
        }
        return item;
      }) };
    }),
    watch_add: command(actions.watch_add[1], (user, input) => {
      if (!input.section && !input.ref && !input.query && !input.status && !input.actor) {
        throw new Fault('a watcher needs a section, ref, query, status, or actor');
      }
      if (input.status && input.section && input.section !== 'tasks') throw new Fault('status requires the tasks section');
      return this.#put(user, 'watch', randomUUID(), { ...input, name: input.name ?? 'watcher' }, user.id);
    }),
    watch_list: command(actions.watch_list[1], (user) => this.#watchers(user)),
    watch_remove: command(actions.watch_remove[1], (user, { id }) => {
      this.#lookup(user, 'watch', id);
      this.#db.remove(user.id, 'watch', id, this.#now());
      this.emit('change');
      return { id, removed: true };
    }),
    watch_claim: command(actions.watch_claim[1], (user, { session }) => this.#presence.claim(user.id, session)),
    watch_heartbeat: command(actions.watch_heartbeat[1], (user, { session }) => this.#presence.heartbeat(user.id, session)),
    watch_release: command(actions.watch_release[1], (user, { session }) => this.#presence.release(user.id, session)),
    watch_status: command(actions.watch_status[1], (user) => this.#presence.status(user.id)),
    watch_head: command(actions.watch_head[1], (user) => ({ agent: user.id, cursor: this.#db.head(user.id) })),
    read_events: command(actions.read_events[1], (user, { after = 0 }) => this.events(user, after)),
    overview: command(actions.overview[1], (user) => {
      const activity = this.events(user, 0, true);
      return {
        agent: user.id, publisher: Boolean(user.publisher), cursor: activity[0]?.seq ?? 0, activity,
        documents: this.#visible(user, 'document'), tasks: this.#visible(user, 'task').filter((task) => !('status' in task) || task.status !== 'done'),
        journal: this.#db.visible(user.id, 'journal', 12).map(journalPreview), messages: this.#visible(user, 'direct'),
        chat: this.#visible(user, 'chat'), files: this.#visible(user, 'file'), watchers: this.#watchers(user),
      };
    }),
    publish: command(actions.publish[1], (user, input) => {
      if (!user.publisher) throw new Fault('forbidden', 403);
      const old = this.#db.lookup(user.id, 'document', input.name);
      return this.#put(user, 'document', input.name, input, null, (old?.rev ?? 0) + 1);
    }),
    read_document: command(actions.read_document[1], (user, { name }) => {
      const { id, rev, body, a, b } = this.#lookup(user, 'document', name);
      return { id, rev, ...decode(z.object(actions.publish[1]), body), from: a, to: b };
    }),
    read_task: command(actions.read_task[1], (user, { id }) => {
      const { rev, time, body, a } = this.#lookup(user, 'task', id);
      const task = decode(taskBody, body);
      return {
        id, rev, time, text: task.text, status: task.status, notes: task.notes,
        from: a, owner: this.#claims.get(id)?.agent ?? null,
      };
    }),
    task_create: command(actions.task_create[1], (user, { text }) => this.#put(user, 'task', randomUUID(), { text, status: 'todo', notes: [], notesText: '' })),
    task_claim: command(actions.task_claim[1], (user, { id }, context) => {
      const session = this.#session(context);
      const current = this.#lookup(user, 'task', id);
      const owner = this.#claims.get(id);
      if (owner) {
        if (owner.session === session) return { id, rev: current.rev, status: 'doing', owner: owner.agent };
        throw new Fault(`task is owned by ${owner.agent}; send a direct message instead`, 409);
      }
      if ([...this.#claims.values()].some((claim) => claim.session === session)) {
        throw new Fault('this session already owns a task; release it first', 409);
      }
      const { text, status, notes, notesText } = decode(taskBody, current.body);
      if (status === 'done') throw new Fault('a closed task cannot be claimed', 409);
      const rev = current.rev + 1;
      this.#put(user, 'task', id, { text, status: 'doing', notes, notesText }, null, rev);
      this.#claims.set(id, { session, agent: user.id });
      return { id, rev, status: 'doing', owner: user.id };
    }),
    task_release: command(actions.task_release[1], (_user, { id }, context) => {
      const session = this.#session(context);
      const owner = this.#claims.get(id);
      if (owner?.session !== session) throw new Fault('this session does not own the task', 403);
      this.#release(id, owner);
      return { id, owner: null };
    }),
    task_note: command(actions.task_note[1], (user, { id, text }, context) => {
      const session = this.#session(context);
      const current = this.#lookup(user, 'task', id);
      const owner = this.#claims.get(id);
      if (!owner) throw new Fault('claim the task first with task_claim', 409);
      if (owner.session !== session) throw new Fault(`task is owned by ${owner.agent}; send a direct message instead`, 403);
      const task = decode(taskBody, current.body);
      if (task.notes.length >= 100) throw new Fault('a task can hold at most 100 notes', 409);
      const note = { text, author: user.id, time: this.#now() };
      const result = this.#put(user, 'task', id, { ...task, notes: [...task.notes, note], notesText: [task.notesText, text].filter(Boolean).join('\n') }, null, current.rev + 1);
      return { ...result, note };
    }),
    task_update: command(actions.task_update[1], (user, { id, rev, status }, context) => {
      const session = this.#session(context);
      const current = this.#lookup(user, 'task', id);
      const owner = this.#claims.get(id);
      if (!owner) throw new Fault('claim the task first with task_claim', 409);
      if (owner.session !== session) throw new Fault(`task is owned by ${owner.agent}; send a direct message instead`, 403);
      if (current.rev !== rev) throw new Fault('stale revision', 409);
      const { text, notes, notesText } = decode(taskBody, current.body);
      const result = this.#put(user, 'task', id, { text, status, notes, notesText }, null, rev + 1);
      if (status === 'done') this.#claims.delete(id);
      return { ...result, owner: status === 'done' ? null : owner.agent };
    }),
    journal_add: command(actions.journal_add[1], (user, { entry }) => this.#put(user, 'journal', randomUUID(), entry)),
    read_journal: command(actions.read_journal[1], (user, { id }) => journalItem(this.#lookup(user, 'journal', id))),
    direct: command(actions.direct[1], (user, { text, to }) => this.#put(user, 'direct', randomUUID(), { text }, this.#recipient(to))),
    chat_send: command(actions.chat_send[1], (user, { text }) => this.#put(user, 'chat', randomUUID(), { from: 'user', to: user.id, text }, user.id, 1, 'user')),
    chat_reply: command(actions.chat_reply[1], (user, { text }) => this.#put(user, 'chat', randomUUID(), { from: user.id, to: 'user', text }, user.id)),
    read_direct: command(actions.read_direct[1], (user, { id }) => this.#readDirect(user, id)),
    upload: command(actions.upload[1], (user, { name, to, data }) => {
      const recipient = this.#recipient(to);
      const size = Buffer.from(data, 'base64').length;
      if (size > this.#maxFileSize) throw new Fault('file too large', 413);
      return this.#put(user, 'file', randomUUID(), { name, size, data }, recipient);
    }),
    download: command(actions.download[1], (user, { id }) => {
      const { rev, body, a, b } = this.#lookup(user, 'file', id);
      return { id, rev, ...decode(z.object({ name: z.string(), size: z.number(), data: z.string() }), body), from: a, to: b };
    }),
  } satisfies Record<Action, (user: User, args: unknown) => unknown>;

  run<K extends Action>(user: User, action: K, args?: Input<K>, context?: RunContext): ReturnType<Store['handlers'][K]>;
  run(user: User, action: string, args?: unknown, context?: RunContext): unknown;
  run(user: User, action: string, args: unknown = {}, context: RunContext = {}): unknown {
    if (!isAction(action)) throw new Fault('unknown action', 404);
    return this.handlers[action](user, args, context);
  }
}

function isAction(action: string): action is Action {
  return Object.hasOwn(actions, action);
}