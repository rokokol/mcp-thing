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
const recordSections = { tasks: 'task', messages: 'direct', memory: 'memory', documents: 'document', files: 'file' };
const section = z.enum([...Object.keys(recordSections), 'activity']);
const visibility = '(b IS NULL OR a = ? OR b = ?)';
const fold = (value) => String(value ?? '').normalize('NFKC').toLowerCase();

function recordItem(kind, { body, a, b, ...row }) {
  const parsed = JSON.parse(body);
  if (kind === 'file') delete parsed.data;
  if (kind === 'document') delete parsed.text;
  return { ...row, ...parsed, from: a, to: b };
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
  read_direct: ['Read one message sent by you or to you', { id }],
  upload: ['Share a file with the team or one agent', { name, to: name.optional(), data: z.base64().max(Math.ceil(maxFile / 3) * 4) }],
  download: ['Read a file that was shared with you', { id }],
  agents: ['List the contact IDs of agents in this workspace', {}],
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
  constructor(path, agents = []) {
    super();
    this.setMaxListeners(0);
    this.agents = agents;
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
        : "id || ' ' || a || ' ' || coalesce(b, '') || ' ' || coalesce(json_extract(body, '$.text'), '') || ' ' || coalesce(json_extract(body, '$.name'), '')";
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
      ORDER BY seq ${order} LIMIT 100`).all(after, user.id, user.id);
  }

  lookup(user, kind, key) {
    const row = this.db.prepare(`SELECT rev, body, a, b FROM records WHERE kind = ? AND id = ?
      AND ${visibility}`).get(kind, key, user.id, user.id);
    if (!row) throw new Fault('not found', 404);
    return { id: key, rev: row.rev, ...JSON.parse(row.body), from: row.a, to: row.b };
  }

  put(user, kind, key, body, to = null, rev = 1) {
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
        .run(kind, key, user.id, user.id, to, time);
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
      case 'agents': return this.agents;
      case 'browse': return this.browse(user, input);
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
          memory: this.visible(user, 'memory'), messages: this.visible(user, 'direct'), files: this.visible(user, 'file'),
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
      case 'read_direct': return this.lookup(user, 'direct', input.id);
      case 'upload': {
        const bytes = Buffer.from(input.data, 'base64');
        if (bytes.length > maxFile) throw new Fault('file too large', 413);
        return this.put(user, 'file', randomUUID(), { name: input.name, size: bytes.length, data: input.data }, input.to ?? null);
      }
      case 'download': return this.lookup(user, 'file', input.id);
    }
  }
}
