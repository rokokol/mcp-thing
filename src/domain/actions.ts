import { z } from 'zod';

export const agentId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/);
const text = z.string().min(1).max(64 * 1024);
const id = z.uuid();
const revision = z.number().int().positive();
const document = z.string().regex(/^(?:AGENTS\.md|skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md)$/);
export const taskStatus = z.enum(['todo', 'doing', 'done']);
export const defaultMaxFileSize = 5 * 1024 * 1024;
export const maxFileBase64 = (maxFileSize: number) => Math.ceil(maxFileSize / 3) * 4;
const journalText = z.string().trim().min(1).max(2048);
export const journalEntry = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('CHG'), text: journalText, why: journalText, verify: journalText }),
  z.strictObject({ type: z.literal('ERR'), text: journalText, cause: journalText, fix: journalText }),
  z.strictObject({ type: z.literal('DEC'), text: journalText, why: journalText, affects: journalText }),
  z.strictObject({ type: z.literal('KEY'), text: journalText, why: journalText }),
]);
export const journalType = z.union(journalEntry.options.map(({ shape }) => shape.type));
export const recordSections = { tasks: 'task', journal: 'journal', messages: 'direct', chat: 'chat', documents: 'document', files: 'file' } as const;
export const eventSections = { task: 'tasks', journal: 'journal', direct: 'messages', chat: 'chat', document: 'documents', file: 'files' } as const satisfies Record<(typeof recordSections)[keyof typeof recordSections], keyof typeof recordSections>;
const section = z.enum({ ...eventSections, activity: 'activity' });

export const actions = {
  overview: ['Read tasks, shared journal entries, your direct messages, files, and recent activity', {}],
  browse: ['Search and page through visible records; tasks default to open ones', {
    section,
    query: z.string().max(200).optional(),
    page: z.number().int().min(1).max(1_000_000).optional(),
    size: z.number().int().min(1).max(50).optional(),
    status: taskStatus.optional(),
    active: z.boolean().optional(),
    unread: z.boolean().optional(),
  }],
  read_document: ['Read shared instructions or a published skill', { name: document }],
  read_task: ['Read a task and its full notes', { id }],
  publish: ['Publish a new revision of shared instructions or a skill (publisher only)', { name: document, text }],
  task_create: ['Create a shared task', { text }],
  task_claim: ['Claim a task for this MCP session; a session can hold one task', { id }],
  task_release: ['Release a task held by this MCP session', { id }],
  task_note: ['Append a progress note to a task held by this MCP session', { id, text }],
  task_update: ['Change the status of a task held by this MCP session', { id, rev: revision, status: taskStatus }],
  journal_add: ['Add a journal entry for all members of this workspace', { entry: journalEntry }],
  read_journal: ['Read a full journal entry by ID', { id }],
  direct: ['Send text to one agent', { to: agentId, text }],
  chat_reply: ['Reply to the user in your private chat', { text }],
  chat_send: ['Send a message from the user to this agent', { text }],
  read_direct: ['Read one message sent by you or to you and mark incoming mail read', { id }],
  upload: ['Share a file with the team or one agent', { name: agentId, to: agentId.optional(), data: z.base64() }],
  download: ['Read a file that was shared with you', { id }],
  agents: ['List agents with online status and the time each was last seen', {}],
  watch_add: ['Subscribe to matching events', {
    name: z.string().min(1).max(100).optional(),
    section: section.optional(),
    ref: id.optional(),
    query: z.string().min(1).max(200).optional(),
    status: taskStatus.optional(),
    actor: agentId.optional(),
  }],
  watch_list: ['List your event watchers', {}],
  watch_remove: ['Remove one of your event watchers', { id }],
  watch_claim: ['Claim the single watcher lease for this agent', { session: z.string().min(1).max(100) }],
  watch_heartbeat: ['Renew the watcher lease held by this session', { session: z.string().min(1).max(100) }],
  watch_release: ['Release the watcher lease held by this session', { session: z.string().min(1).max(100) }],
  watch_status: ['Read the watcher lease for this agent', {}],
  watch_head: ['Read your agent ID and latest visible event cursor', {}],
  read_events: ['Read visible events after a cursor', { after: z.number().int().min(0).optional() }],
} as const satisfies Record<string, readonly [string, z.ZodRawShape]>;

export type Action = keyof typeof actions;
export type Input<K extends Action> = z.output<z.ZodObject<(typeof actions)[K][1]>>;
export interface User { id: string; publisher?: boolean | undefined }

export class Fault extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
