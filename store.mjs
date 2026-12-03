import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const text = z.string().min(1).max(64 * 1024);
const id = z.uuid();
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/);
const document = z.string().regex(/^(?:AGENTS\.md|skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md)$/);
const status = z.enum(['todo', 'doing', 'done']);
const maxFile = 512 * 1024;
const recordSections = { tasks: 'task', messages: 'direct', chat: 'chat', memory: 'memory', documents: 'document', files: 'file' };
const section = z.enum([...Object.keys(recordSections), 'activity']);
const eventSections = { task: 'tasks', direct: 'messages', chat: 'chat', memory: 'memory', document: 'documents', file: 'files' };
const presenceTtlMs = 60_000;
const watcherTtlMs = 90_000;
const visibility = '(b IS NULL OR a = ? OR b = ?)';
const fold = (value) => String(value ?? '').normalize('NFKC').toLowerCase();

function recordItem(kind, { body, a, b, ...row }) {
  const parsed = JSON.parse(body);
  if (kind === 'file') delete parsed.data;
  if (kind === 'document') delete parsed.text;
  return kind === 'chat' ? { ...row, ...parsed } : { ...row, ...parsed, from: a, to: b };
}

export const actions = {
  overview: ['Read tasks, your memory, your direct messages, files, and recent activity', {}],
  browse: ['Search and page through the records visible to you', {
    section,
    query: z.string().max(200).optional(),
    page: z.number().int().min(1).max(1_000_000).optional(),
    size: z.number().int().min(1).max(50).optional(),
    status: status.optional(),
  }],
  read_document: ['Read shared instructions or a published skill', { name: document }],
  publish: ['Publish a new revision of shared instructions or a skill (admin only)', { name: document, text }],
  task_create: ['Create a shared task', { text }],
  task_update: ['Change the status of a shared task if its revision is current', { id, rev: z.number().int().positive(), status }],
  remember: ['Append a private note to your memory', { text }],
  direct: ['Send text to one agent', { to: name, text }],
  chat_reply: ['Reply to the user in your private chat', { text }],
  chat_send: ['Send a message from the user to this agent', { text }],
  edit_chat: ['Edit a message in the private user-agent chat', { id, rev: z.number().int().positive(), text }],
  read_direct: ['Read one message sent by you or to you', { id }],
  edit_direct: ['Edit a direct message that you sent', { id, rev: z.number().int().positive(), text }],
  upload: ['Share a file with the team or one agent', { name, to: name.optional(), data: z.base64().max(Math.ceil(maxFile / 3) * 4) }],
  download: ['Read a file that was shared with you', { id }],
  agents: ['List agents with online status and the time each was last seen', {}],
  watch_add: ['Subscribe to matching events; the watcher receives an event reference when one matches', {
    name: z.string().min(1).max(100).optional(),
    section: section.optional(),
    ref: id.optional(),
    query: z.string().min(1).max(200).optional(),
    status: status.optional(),
    actor: name.optional(),
  }],
  watch_list: ['List your event watchers', {}],
  watch_remove: ['Remove one of your event watchers', { id }],
  watch_claim: ['Claim the single watcher lease for this agent', { session: z.string().min(1).max(100) }],
  watch_heartbeat: ['Renew the watcher lease held by this session', { session: z.string().min(1).max(100) }],
  watch_release: ['Release the watcher lease held by this session', { session: z.string().min(1).max(100) }],
  watch_status: ['Read the watcher lease for this agent', {}],
  watch_head: ['Read your agent ID and latest visible event cursor', {}],
  read_events: ['Read visible events after a cursor', { after: z.number().int().min(0).optional() }],
};

export class Fault extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export class Store extends EventEmitter {
  constructor(path, agents = [], { now = Date.now, presenceTtl = presenceTtlMs, watcherTtl = watcherTtlMs } = {}) {
    super();
    this.setMaxListeners(0);
    this.agents = agents;
    this.now = now;
    this.presenceTtl = presenceTtl;
    this.watcherTtl = watcherTtl;
    this.presence = new Map();
    this.leases = new Map();
    this.db = new DatabaseSync(path);
    this.db.function('search_fold', { deterministic: true }, fold);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS records (
        kind TEXT NOT NULL, id TEXT NOT NULL, a TEXT NOT NULL, b TEXT,
        rev INTEGER NOT NULL, time INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (kind, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL,
        ref TEXT NOT NULL, actor TEXT NOT NULL, a TEXT NOT NULL, b TEXT,
        time INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS record_recent ON records (kind, time DESC);
      CREATE INDEX IF NOT EXISTS event_first ON events (a, seq);
      CREATE INDEX IF NOT EXISTS event_second ON events (b, seq);
    `);
  }

  close() { this.db.close(); }

  touch(id) { this.presence.set(id, this.now()); }

  agentsStatus() {
    const now = this.now();
    return this.agents.map((id) => {
      const lastSeen = this.presence.get(id) ?? null;
      const lease = this.leases.get(id);
      return {
        id,
        online: lastSeen !== null && now - lastSeen < this.presenceTtl,
        lastSeen,
        watching: lease && lease.expires > now ? lease.session : null,
      };
    });
  }

  watchClaim(user, session) {
    const now = this.now();
    const current = this.leases.get(user.id);
    if (current && current.expires > now && current.session !== session) {
      throw new Fault(`watcher is already active in another session (${current.session})`, 409);
    }
    const lease = { session, expires: now + this.watcherTtl };
    this.leases.set(user.id, lease);
    return { agent: user.id, session, expires: lease.expires };
  }

  watchHeartbeat(user, session) {
    const current = this.leases.get(user.id);
    if (!current || current.session !== session) throw new Fault('this session does not hold the watcher lease', 409);
    current.expires = this.now() + this.watcherTtl;
    return { agent: user.id, session, expires: current.expires };
  }

  watchRelease(user, session) {
    const current = this.leases.get(user.id);
    if (current?.session === session) this.leases.delete(user.id);
    return { agent: user.id, released: current?.session === session };
  }

  watchStatus(user) {
    const current = this.leases.get(user.id);
    return current && current.expires > this.now()
      ? { agent: user.id, session: current.session, expires: current.expires }
      : { agent: user.id, session: null, expires: null };
  }

  visible(user, kind, limit = 100) {
    return this.db.prepare(`SELECT id, a, b, rev, time, body FROM records
      WHERE kind = ? AND ${visibility}
      ORDER BY time DESC, rowid DESC LIMIT ?`).all(kind, user.id, user.id, limit)
      .map((row) => recordItem(kind, row));
  }

  browse(user, { section, query, page = 1, size = 12, status }) {
    if (status && section !== 'tasks') throw new Fault('status requires the tasks section');
    const activity = section === 'activity';
    const kind = recordSections[section];
    const source = activity ? 'events' : 'records';
    const where = [visibility];
    const params = [user.id, user.id];
    if (!activity) { where.push('kind = ?'); params.push(kind); }
    if (status) { where.push("json_extract(body, '$.status') = ?"); params.push(status); }
    const needle = fold(query?.trim());
    if (needle) {
      const fields = activity
        ? "type || ' ' || actor || ' ' || ref"
        : "id || ' ' || a || ' ' || coalesce(b, '') || ' ' || coalesce(json_extract(body, '$.from'), '') || ' ' || coalesce(json_extract(body, '$.to'), '') || ' ' || coalesce(json_extract(body, '$.text'), '') || ' ' || coalesce(json_extract(body, '$.name'), '')";
      where.push(`instr(search_fold(${fields}), ?) > 0`);
      params.push(needle);
    }
    const predicate = where.join(' AND ');
    const { total } = this.db.prepare(`SELECT count(*) AS total FROM ${source} WHERE ${predicate}`).get(...params);
    const pages = Math.max(1, Math.ceil(total / size));
    page = Math.min(page, pages);
    const columns = activity ? 'seq, type, ref, actor, time' : 'id, a, b, rev, time, body';
    const order = activity ? 'seq DESC' : 'time DESC, rowid DESC';
    const rows = this.db.prepare(`SELECT ${columns} FROM ${source} WHERE ${predicate}
      ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, size, (page - 1) * size);
    return { items: activity ? rows : rows.map((row) => recordItem(kind, row)), page, size, pages, total };
  }

  events(user, after, descending = false) {
    const order = descending ? 'DESC' : 'ASC';
    return this.db.prepare(`SELECT seq, type, ref, actor, time FROM events
      WHERE seq > ? AND ${visibility}
      ORDER BY seq ${order} LIMIT 100`).all(after, user.id, user.id)
      .map((event) => ({ ...event, watchers: this.matchingWatchers(user, event).map(({ id }) => id) }));
  }

  watchers(user) {
    return this.visible(user, 'watch', 200).map(({ id, name, section, ref, query, status, actor, time }) => ({
      id, name, section, ref, query, status, actor, time,
    }));
  }

  matchingWatchers(user, event) {
    const recordSection = eventSections[event.type];
    return this.watchers(user).filter((watcher) => {
      if (watcher.section && watcher.section !== 'activity' && watcher.section !== recordSection) return false;
      if (watcher.ref && watcher.ref !== event.ref) return false;
      if (watcher.actor && watcher.actor !== event.actor) return false;
      if (watcher.status) {
        if (event.type !== 'task') return false;
        try {
          if (this.lookup(user, 'task', event.ref).status !== watcher.status) return false;
        } catch { return false; }
      }
      if (watcher.query) {
        let record = '';
        if (recordSection) {
          try {
            const item = this.lookup(user, recordSections[recordSection], event.ref);
            record = [item.text, item.name, item.from, item.to].filter(Boolean).join(' ');
          } catch { return false; }
        }
        const haystack = [event.type, event.actor, event.ref, record].join(' ');
        if (!fold(haystack).includes(fold(watcher.query))) return false;
      }
      return Boolean(watcher.section || watcher.ref || watcher.query || watcher.status || watcher.actor);
    });
  }

  remove(user, kind, key) {
    const view = this.lookup(user, kind, key);
    if (view.from !== user.id) throw new Fault('forbidden', 403);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM records WHERE kind = ? AND id = ? AND a = ?').run(kind, key, user.id);
      this.db.prepare('INSERT INTO events (type, ref, actor, a, b, time) VALUES (?, ?, ?, ?, ?, ?)')
        .run(kind, key, user.id, user.id, user.id, this.now());
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.emit('change');
    return { id: key, removed: true };
  }

  lookup(user, kind, key) {
    const row = this.db.prepare(`SELECT rev, body, a, b FROM records WHERE kind = ? AND id = ?
      AND ${visibility}`).get(kind, key, user.id, user.id);
    if (!row) throw new Fault('not found', 404);
    const parsed = JSON.parse(row.body);
    return kind === 'chat'
      ? { id: key, rev: row.rev, ...parsed }
      : { id: key, rev: row.rev, ...parsed, from: row.a, to: row.b };
  }

  put(user, kind, key, body, to = null, rev = 1, actor = user.id) {
    const time = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (rev === 1) {
        this.db.prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(kind, key, user.id, to, rev, time, JSON.stringify(body));
      } else {
        const result = this.db.prepare(`UPDATE records SET body = ?, time = ?, rev = ?
          WHERE kind = ? AND id = ? AND rev = ?`).run(JSON.stringify(body), time, rev, kind, key, rev - 1);
        if (result.changes !== 1) throw new Fault('stale revision', 409);
      }
      this.db.prepare('INSERT INTO events (type, ref, actor, a, b, time) VALUES (?, ?, ?, ?, ?, ?)')
        .run(kind, key, actor, user.id, to, time);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.emit('change');
    return { id: key, rev };
  }

  run(user, action, args = {}) {
    if (!Object.hasOwn(actions, action)) throw new Fault('unknown action', 404);
    const result = z.strictObject(actions[action][1]).safeParse(args);
    if (!result.success) throw new Fault('invalid arguments');
    const input = result.data;
    if (input.to && this.agents.length && !this.agents.includes(input.to)) throw new Fault('unknown recipient', 404);
    switch (action) {
      case 'agents': return this.agentsStatus();
      case 'browse': return this.browse(user, input);
      case 'watch_add': {
        if (!input.section && !input.ref && !input.query && !input.status && !input.actor) {
          throw new Fault('a watcher needs a section, ref, query, status, or actor');
        }
        if (input.status && input.section && input.section !== 'tasks') throw new Fault('status requires the tasks section');
        return this.put(user, 'watch', randomUUID(), {
          name: input.name ?? 'watcher', section: input.section, ref: input.ref,
          query: input.query, status: input.status, actor: input.actor,
        }, user.id);
      }
      case 'watch_list': return this.watchers(user);
      case 'watch_remove': return this.remove(user, 'watch', input.id);
      case 'watch_claim': return this.watchClaim(user, input.session);
      case 'watch_heartbeat': return this.watchHeartbeat(user, input.session);
      case 'watch_release': return this.watchRelease(user, input.session);
      case 'watch_status': return this.watchStatus(user);
      case 'watch_head': {
        const { seq } = this.db.prepare(`SELECT coalesce(max(seq), 0) AS seq FROM events WHERE ${visibility}`)
          .get(user.id, user.id);
        return { agent: user.id, cursor: seq };
      }
      case 'read_events': return this.events(user, input.after ?? 0);
      case 'overview': {
        const activity = this.events(user, 0, true);
        return {
          agent: user.id, admin: Boolean(user.admin), cursor: activity[0]?.seq ?? 0, activity,
          documents: this.visible(user, 'document'), tasks: this.visible(user, 'task'),
          memory: this.visible(user, 'memory'), messages: this.visible(user, 'direct'), chat: this.visible(user, 'chat'), files: this.visible(user, 'file'),
          watchers: this.watchers(user),
        };
      }
      case 'publish': {
        if (!user.admin) throw new Fault('forbidden', 403);
        const old = this.db.prepare("SELECT rev FROM records WHERE kind = 'document' AND id = ?").get(input.name);
        return this.put(user, 'document', input.name, input, null, (old?.rev ?? 0) + 1);
      }
      case 'read_document': return this.lookup(user, 'document', input.name);
      case 'task_create': return this.put(user, 'task', randomUUID(), { text: input.text, status: 'todo' });
      case 'task_update': {
        const current = this.lookup(user, 'task', input.id);
        if (current.rev !== input.rev) throw new Fault('stale revision', 409);
        return this.put(user, 'task', input.id, { text: current.text, status: input.status }, null, input.rev + 1);
      }
      case 'remember': return this.put(user, 'memory', randomUUID(), input, user.id);
      case 'direct': return this.put(user, 'direct', randomUUID(), { text: input.text }, input.to);
      case 'chat_send': return this.put(user, 'chat', randomUUID(), { from: 'user', to: user.id, text: input.text }, user.id, 1, 'user');
      case 'chat_reply': return this.put(user, 'chat', randomUUID(), { from: user.id, to: 'user', text: input.text }, user.id);
      case 'edit_chat': {
        const current = this.lookup(user, 'chat', input.id);
        if (current.from !== 'user') throw new Fault('only user messages are editable here', 403);
        if (current.rev !== input.rev) throw new Fault('stale revision', 409);
        return this.put(user, 'chat', input.id, { ...current, text: input.text, editedAt: this.now() }, user.id, input.rev + 1, 'user');
      }
      case 'read_direct': return this.lookup(user, 'direct', input.id);
      case 'edit_direct': {
        const current = this.lookup(user, 'direct', input.id);
        if (current.from !== user.id) throw new Fault('forbidden', 403);
        if (current.rev !== input.rev) throw new Fault('stale revision', 409);
        if (!current.to) throw new Fault('message has no recipient');
        return this.put(user, 'direct', input.id, { text: input.text, editedAt: this.now() }, current.to, input.rev + 1);
      }
      case 'upload': {
        const bytes = Buffer.from(input.data, 'base64');
        if (bytes.length > maxFile) throw new Fault('file too large', 413);
        return this.put(user, 'file', randomUUID(), { name: input.name, size: bytes.length, data: input.data }, input.to ?? null);
      }
      case 'download': return this.lookup(user, 'file', input.id);
    }
  }
}
