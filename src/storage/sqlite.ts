import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { type eventSections, Fault, type Input, recordSections } from '../domain/actions.ts';

export type RecordKind = keyof typeof eventSections | 'watch';
const visibility = '(b IS NULL OR a = ? OR b = ?)';
const eventVisibility = `${visibility} AND type != 'memory'`;
export const fold = (value: string | null | undefined) => (value ?? '').normalize('NFKC').toLowerCase();
const recordRow = z.object({ id: z.string(), a: z.string(), b: z.string().nullable(), rev: z.number(), time: z.number(), body: z.string() });
const eventRow = z.object({ seq: z.number(), type: z.enum({ ...recordSections, watcher: 'watch' }), ref: z.string(), actor: z.string(), time: z.number() });
export type RecordRow = z.infer<typeof recordRow>;
export type EventRow = z.infer<typeof eventRow>;
const headRow = z.object({ seq: z.number() });
const countRow = z.object({ total: z.number() });

export class SqliteWorkspace {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.function('search_fold', { deterministic: true }, (value) => fold(typeof value === 'string' ? value : null));
    this.#db.exec(`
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

  close() { this.#db.close(); }

  resetDoing() {
    this.#db.prepare("UPDATE records SET body = json_set(body, '$.status', 'todo') WHERE kind = 'task' AND json_extract(body, '$.status') = 'doing'").run();
  }

  visible(user: string, kind: RecordKind, limit: number) {
    return this.#db.prepare(`SELECT id, a, b, rev, time, body FROM records
      WHERE kind = ? AND ${visibility} AND NOT (kind = 'watch' AND json_extract(body, '$.section') IS 'memory')
      ORDER BY time DESC, rowid DESC LIMIT ?`).all(kind, user, user, limit).map((row) => recordRow.parse(row));
  }

  browse(user: string, { section, query, page = 1, size = 12, status, active, unread }: Input<'browse'>) {
    if (status && section !== 'tasks') throw new Fault('status requires the tasks section');
    if (active && section !== 'tasks') throw new Fault('active requires the tasks section');
    if (unread && section !== 'messages') throw new Fault('unread requires the messages section');
    if (status && active) throw new Fault('status and active cannot be combined');
    const unreadOnly = section === 'messages' && unread !== false;
    const openOnly = section === 'tasks' && !status && active !== false;
    const kind = section === 'activity' ? null : recordSections[section];
    const source = kind ? 'records' : 'events';
    const where = [kind ? visibility : eventVisibility];
    const params: SQLInputValue[] = [user, user];
    if (kind) { where.push('kind = ?'); params.push(kind); }
    if (status) { where.push("json_extract(body, '$.status') = ?"); params.push(status); }
    if (openOnly) where.push("json_extract(body, '$.status') != 'done'");
    if (unreadOnly) { where.push('b = ?'); where.push("json_extract(body, '$.readAt') IS NULL"); params.push(user); }
    const needle = fold(query?.trim());
    if (needle) {
      const fields = kind === 'journal'
        ? "id || ' ' || a || ' ' || (SELECT group_concat(value, ' ') FROM json_each(body))"
        : kind
        ? "id || ' ' || a || ' ' || coalesce(b, '') || ' ' || coalesce(json_extract(body, '$.from'), '') || ' ' || coalesce(json_extract(body, '$.to'), '') || ' ' || coalesce(json_extract(body, '$.text'), '') || ' ' || coalesce(json_extract(body, '$.notesText'), '') || ' ' || coalesce(json_extract(body, '$.name'), '')"
        : "type || ' ' || actor || ' ' || ref";
      where.push(`instr(search_fold(${fields}), ?) > 0`);
      params.push(needle);
    }
    const predicate = where.join(' AND ');
    const { total } = countRow.parse(this.#db.prepare(`SELECT count(*) AS total FROM ${source} WHERE ${predicate}`).get(...params));
    const pages = Math.max(1, Math.ceil(total / size));
    page = Math.min(page, pages);
    const columns = kind ? 'id, a, b, rev, time, body' : 'seq, type, ref, actor, time';
    const order = kind ? 'time DESC, rowid DESC' : 'seq DESC';
    const rows = this.#db.prepare(`SELECT ${columns} FROM ${source} WHERE ${predicate}
      ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, size, (page - 1) * size);
    return { page, size, pages, total, result: kind
      ? { kind, rows: rows.map((row) => recordRow.parse(row)) }
      : { kind: null, rows: rows.map((row) => eventRow.parse(row)) } };
  }

  head(user: string) {
    return headRow.parse(this.#db.prepare(`SELECT coalesce(max(seq), 0) AS seq FROM events WHERE ${eventVisibility}`).get(user, user)).seq;
  }

  events(user: string, after: number, descending: boolean) {
    const order = descending ? 'DESC' : 'ASC';
    return this.#db.prepare(`SELECT seq, type, ref, actor, time FROM events
      WHERE seq > ? AND ${eventVisibility} ORDER BY seq ${order} LIMIT 100`).all(after, user, user).map((row) => eventRow.parse(row));
  }

  lookup(user: string, kind: RecordKind, id: string) {
    const row = this.#db.prepare(`SELECT id, a, b, rev, time, body FROM records WHERE kind = ? AND id = ?
      AND ${visibility}`).get(kind, id, user, user);
    return row === undefined ? undefined : recordRow.parse(row);
  }

  #append(kind: RecordKind, id: string, actor: string, owner: string, to: string | null, time: number) {
    this.#db.prepare('INSERT INTO events (type, ref, actor, a, b, time) VALUES (?, ?, ?, ?, ?, ?)')
      .run(kind, id, actor, owner, to, time);
  }

  #transaction(write: () => void) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  remove(owner: string, kind: RecordKind, id: string, time: number) {
    this.#transaction(() => {
      this.#db.prepare('DELETE FROM records WHERE kind = ? AND id = ? AND a = ?').run(kind, id, owner);
      this.#append(kind, id, owner, owner, owner, time);
    });
  }

  put(owner: string, kind: RecordKind, id: string, body: object, to: string | null, rev: number, actor: string, time: number) {
    this.#transaction(() => {
      const data = JSON.stringify(body);
      if (rev === 1) {
        this.#db.prepare('INSERT INTO records (kind, id, a, b, rev, time, body) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(kind, id, owner, to, rev, time, data);
      } else {
        const result = this.#db.prepare(`UPDATE records SET body = ?, time = ?, rev = ?
          WHERE kind = ? AND id = ? AND rev = ?`).run(data, time, rev, kind, id, rev - 1);
        if (result.changes !== 1) throw new Fault('stale revision', 409);
      }
      this.#append(kind, id, actor, owner, to, time);
    });
  }
}
