import { z } from 'zod';
import { createClient, listWorkspaces, type WorkspaceClient } from '../client/http.ts';
import { journalEntry, journalType } from '../domain/actions.ts';

const sections = {
  tasks: { title: 'Tasks', search: 'Search tasks', empty: 'No task matches this view', path: 'M8 5h12M8 12h12M8 19h12M3 5h1M3 12h1M3 19h1' },
  journal: { title: 'Journal', search: 'Search journal entries', empty: 'No journal entries to show', path: 'M5 4h12a2 2 0 0 1 2 2v14H5zM8 4v16M11 8h5M11 12h5' },
  messages: { title: 'Direct messages', search: 'Search messages or agent names', empty: 'No messages to show', path: 'M4 5h16v10H9l-5 4zm4 4h8m-8 3h5' },
  chat: { title: 'Chat', search: 'Search the chat', empty: 'No messages yet', path: 'M4 5h16v9H9l-5 4zm4 4h8m-8 3h5' },
  activity: { title: 'Activity', search: 'Search by agent, event, or ID', empty: 'No events to show', path: 'M3 12h5l3-6 3 12 3-6h4' },
  documents: { title: 'Documents', search: 'Search names or document text', empty: 'No documents to show', path: 'M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6' },
  files: { title: 'Files', search: 'Search file names or agent names', empty: 'No files to show', path: 'M3 7h7l2 2h9v10H3zM3 7V5h7l2 2h7v2' },
  agents: { title: 'Agents', search: '', empty: 'No agents are configured', path: 'M16 20v-1.5a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4V20M9.5 10.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M17 11a3 3 0 1 0 0-6M21 20v-1.5a4 4 0 0 0-3-3.87' },
};
type Section = keyof typeof sections;
type BrowseSection = Exclude<Section, 'agents'>;
const states = { todo: 'To do', doing: 'In progress', done: 'Done' };
const events = new Map<string, { label: string; section?: BrowseSection }>([
  ['task', { label: 'Task update', section: 'tasks' }],
  ['direct', { label: 'Direct message', section: 'messages' }],
  ['chat', { label: 'Chat message', section: 'chat' }],
  ['journal', { label: 'Journal entry', section: 'journal' }],
  ['document', { label: 'Document update', section: 'documents' }],
  ['file', { label: 'File shared', section: 'files' }],
  ['watch', { label: 'Watcher update' }],
]);

const timestamp = z.int().min(-8.64e15).max(8.64e15);
const recordId = z.string().min(1);
const revision = z.object({ id: recordId, rev: z.int().positive() });
const timed = { time: timestamp };
const message = { text: z.string(), from: z.string() };
const directMessage = z.object({ text: z.string() });
function rowSchema<K extends BrowseSection, S extends z.ZodRawShape>(section: K, shape: S) {
  return z.object(shape).transform((data) => ({ section, data }));
}
const rowSchemas = {
  tasks: rowSchema('tasks', { ...timed, id: recordId, text: z.string(), from: z.string(), status: z.enum(['todo', 'doing', 'done']), owner: z.string().nullable(), notesCount: z.int().nonnegative() }),
  messages: rowSchema('messages', { ...timed, id: recordId, ...message, to: z.string(), readAt: timestamp.nullable().default(null) }),
  chat: rowSchema('chat', { ...timed, ...message, ...revision.shape }),
  journal: rowSchema('journal', { ...timed, ...revision.shape, from: z.string(), type: journalType, text: z.string() }),
  activity: rowSchema('activity', { ...timed, seq: z.int().positive(), type: z.string(), ref: z.string(), actor: z.string() }),
  documents: rowSchema('documents', { ...timed, ...revision.shape, name: z.string() }),
  files: rowSchema('files', { ...timed, id: recordId, name: z.string(), size: z.int().nonnegative(), to: z.string().nullable() }),
};
const browse = z.object({ items: z.array(z.unknown()), page: z.int().positive(), size: z.int().positive(), pages: z.int().positive(), total: z.int().nonnegative() });
const agentsStatus = z.array(z.object({ id: recordId, online: z.boolean(), lastSeen: timestamp.nullable(), watching: z.string().nullable() }));
const documentBody = z.object({ text: z.string() });
const journalBody = z.object({ entry: journalEntry });
const taskBody = z.object({
  text: z.string(), notes: z.array(z.object({ text: z.string(), author: z.string(), time: timestamp })),
});
const downloadBody = z.object({ data: z.base64() });
const watchHead = z.object({ agent: recordId, cursor: z.int().nonnegative() });
const storedCredential = z.object({ token: z.string().min(1), expires: z.number() });

type BrowseRow = z.output<(typeof rowSchemas)[BrowseSection]>;
type BrowseView = Omit<z.output<typeof browse>, 'items'> & { items: BrowseRow[] };
type RowData<K extends BrowseSection> = Extract<BrowseRow, { section: K }>['data'];
interface Session {
  controller: AbortController;
  client: WorkspaceClient;
  signal: AbortSignal;
  token: string;
  agent?: string;
  workspace: string;
  workspaces: readonly string[];
}
const recordLabels = { tasks: 'task', journal: 'journal entry', messages: 'direct message' } as const;
type PreviewSection = keyof typeof recordLabels;
type PreviewRow = Extract<BrowseRow, { section: PreviewSection }>;
function isPreviewSection(section: Section): section is PreviewSection { return Object.hasOwn(recordLabels, section); }
function isPreviewRow(row: BrowseRow): row is PreviewRow { return isPreviewSection(row.section); }

function parseResponse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = z.safeParse(schema, input);
  if (!result.success) throw new Error('The workspace returned an invalid response');
  return result.data;
}

const TOKEN_KEY = 'mcp-thing.token';
const TOKEN_TTL = 30 * 24 * 60 * 60 * 1000;
const THEME_KEY = 'mcp-thing.theme';
const themeOptions = {
  system: { label: 'System', path: 'M3 4h18v13H3zM12 17v4m-4 0h8' },
  light: { label: 'Light', path: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5' },
  dark: { label: 'Dark', path: 'M20.5 15.1A8.8 8.8 0 0 1 8.9 3.5a8.8 8.8 0 1 0 11.6 11.6Z' },
};
type ThemePreference = keyof typeof themeOptions;
const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');
function isTheme(value: string | null): value is ThemePreference {
  return value !== null && Object.hasOwn(themeOptions, value);
}
function storedTheme(): ThemePreference {
  try {
    const value = localStorage.getItem(THEME_KEY);
    if (isTheme(value)) return value;
  } catch { return 'system'; }
  return 'system';
}
let themePreference = storedTheme();
function applyTheme() {
  document.documentElement.dataset.theme = themePreference === 'system' ? (themeMedia.matches ? 'dark' : 'light') : themePreference;
}
applyTheme();
themeMedia.addEventListener('change', applyTheme);
const themeCycle = Object.keys(themeOptions).filter(isTheme);
function nextTheme() {
  const offset = (themeCycle.indexOf(themePreference) + 1) % themeCycle.length;
  return themeCycle[offset] ?? 'system';
}
function mountThemePicker(host: HTMLElement) {
  const button = node('button', 'theme-icon');
  button.type = 'button';
  function paint() {
    const current = themeOptions[themePreference];
    button.setAttribute('aria-label', `Theme: ${current.label}`);
    button.title = `Theme: ${current.label} · Next: ${themeOptions[nextTheme()].label}`;
    button.replaceChildren(icon(current.path));
  }
  button.onclick = () => {
    themePreference = nextTheme();
    applyTheme();
    for (const paintPicker of themePickers) paintPicker();
    try { localStorage.setItem(THEME_KEY, themePreference); } catch { return; }
  };
  host.append(button);
  paint();
  return paint;
}
function requiredElement<T extends HTMLElement>(id: string, type: new () => T): T {
  const element = document.getElementById(id);
  if (!(element instanceof type)) throw new Error(`Missing or invalid dashboard element: ${id}`);
  return element;
}
const elements = {
  agent: requiredElement('agent', HTMLElement),
  browse: requiredElement('browse', HTMLElement),
  'compose-error': requiredElement('compose-error', HTMLElement),
  'compose-form': requiredElement('compose-form', HTMLFormElement),
  'compose-save': requiredElement('compose-save', HTMLButtonElement),
  'compose-text': requiredElement('compose-text', HTMLTextAreaElement),
  connect: requiredElement('connect', HTMLFormElement),
  'connect-button': requiredElement('connect-button', HTMLButtonElement),
  detail: requiredElement('detail', HTMLDialogElement),
  'detail-body': requiredElement('detail-body', HTMLElement),
  'detail-meta': requiredElement('detail-meta', HTMLElement),
  'detail-title': requiredElement('detail-title', HTMLElement),
  disconnect: requiredElement('disconnect', HTMLButtonElement),
  empty: requiredElement('empty', HTMLElement),
  'empty-icon': requiredElement('empty-icon', HTMLElement),
  'empty-note': requiredElement('empty-note', HTMLElement),
  'empty-title': requiredElement('empty-title', HTMLElement),
  error: requiredElement('error', HTMLElement),
  filter: requiredElement('filter', HTMLSelectElement),
  'filter-label': requiredElement('filter-label', HTMLElement),
  items: requiredElement('items', HTMLOListElement),
  login: requiredElement('login', HTMLElement),
  'login-status': requiredElement('login-status', HTMLElement),
  navigation: requiredElement('navigation', HTMLElement),
  next: requiredElement('next', HTMLButtonElement),
  'page-number': requiredElement('page-number', HTMLElement),
  previous: requiredElement('previous', HTMLButtonElement),
  query: requiredElement('query', HTMLInputElement),
  'result-count': requiredElement('result-count', HTMLElement),
  search: requiredElement('search', HTMLElement),
  'section-title': requiredElement('section-title', HTMLElement),
  'record-preview': requiredElement('record-preview', HTMLElement),
  'record-title': requiredElement('record-title', HTMLElement),
  'record-meta': requiredElement('record-meta', HTMLElement),
  'record-body': requiredElement('record-body', HTMLElement),
  size: requiredElement('size', HTMLSelectElement),
  'size-label': requiredElement('size-label', HTMLElement),
  stream: requiredElement('stream', HTMLElement),
  token: requiredElement('token', HTMLInputElement),
  workspace: requiredElement('workspace', HTMLElement),
  'workspace-choice': requiredElement('workspace-choice', HTMLSelectElement),
  'workspace-dialog': requiredElement('workspace-dialog', HTMLDialogElement),
  'workspace-form': requiredElement('workspace-form', HTMLFormElement),
  'workspace-switch': requiredElement('workspace-switch', HTMLSelectElement),
};
const el = <K extends keyof typeof elements>(id: K) => elements[id];
const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let session: Session | undefined;
let debounce: number | undefined;
let refresh: number | undefined;
let pageRequest: AbortController | undefined;
let previewRequest: AbortController | undefined;
let recordRequest: AbortController | undefined;
let selectedRecord: string | undefined;
let sendingChat: Session | undefined;
let pendingConnection: { token: string; agent: string; workspaces: readonly string[] } | undefined;
let selection: { section: Section; page: number; pages: number } = { section: 'tasks', page: 1, pages: 1 };

function readStoredToken() {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (raw !== null) {
      const stored = storedCredential.safeParse(JSON.parse(raw));
      if (stored.success && stored.data.expires > Date.now()) return stored.data.token;
    }
  } catch { /* a malformed or unavailable store behaves as empty */ }
  clearStoredToken();
  return undefined;
}
function saveStoredToken(token: string) {
  try { localStorage.setItem(TOKEN_KEY, JSON.stringify({ token, expires: Date.now() + TOKEN_TTL })); }
  catch { /* private browsing may refuse storage; the session still works */ }
}
function clearStoredToken() {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* no store to clear */ }
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, name?: string, text?: string) {
  const item = document.createElement(tag);
  if (name) item.className = name;
  if (text !== undefined) item.textContent = text;
  return item;
}

function icon(path: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) {
    svg.setAttribute(key, value);
  }
  const shape = document.createElementNS(svg.namespaceURI, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}

function labelDate(time: number) { return stamp.format(time); }
function errorMessage(error: unknown) { return error instanceof Error ? error.message : 'An unexpected error occurred'; }
function setStream(text: string, state: 'live' | 'retry' = 'live') { el('stream').textContent = text; el('stream').dataset.state = state; }
function setError(text = '') { el('error').textContent = text; el('error').hidden = !text; }
function isSection(value: string): value is Section { return Object.hasOwn(sections, value); }
function hashSection() {
  const section = location.hash.slice(1);
  return isSection(section) ? section : 'tasks';
}

function short(text: string, count = 130) {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > count ? `${flat.slice(0, count - 1)}…` : flat;
}

function actionButton(text: string, run: () => void | Promise<void>) {
  const button = node('button', 'quiet', text);
  button.type = 'button';
  async function activate() {
    const active = session;
    try { await run(); }
    catch (error) {
      if (active && session === active && !(error instanceof Error && error.name === 'AbortError')) setError(errorMessage(error));
    }
  }
  button.onclick = () => { void activate(); };
  return button;
}

function showDetail(title: string, meta: string, body: string) {
  el('detail-title').textContent = title;
  el('detail-meta').textContent = meta;
  el('detail-body').textContent = body;
  if (!el('detail').open) el('detail').showModal();
}

async function loadDetail(active: Session, title: string, meta: string, pending: string, load: (signal: AbortSignal) => Promise<string>) {
  previewRequest?.abort();
  previewRequest = new AbortController();
  const { signal } = previewRequest;
  showDetail(title, meta, pending);
  try {
    const body = await load(signal);
    if (!signal.aborted && el('detail').open && session === active) el('detail-body').textContent = body;
  } catch (error) {
    if (!signal.aborted && el('detail').open && session === active) el('detail-body').textContent = errorMessage(error);
  }
}

function clearRecord(section = selection.section) {
  recordRequest?.abort();
  recordRequest = undefined;
  selectedRecord = undefined;
  const name = isPreviewSection(section) ? recordLabels[section] : 'record';
  el('record-title').textContent = `No ${section === 'messages' ? 'message' : name} selected`;
  el('record-meta').textContent = '';
  el('record-body').replaceChildren();
}

function recordHeading(row: PreviewRow, active: Session) {
  if (row.section === 'messages') return row.data.from === active.agent ? `To ${row.data.to}` : `From ${row.data.from}`;
  return short(row.data.text);
}

function markRecordSelection() {
  for (const button of el('items').querySelectorAll<HTMLButtonElement>('[data-record-id]')) {
    if (button.dataset.recordId === selectedRecord) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}

async function viewRecord(row: PreviewRow, active: Session, focus = false) {
  if (session !== active || selection.section !== row.section) return;
  const { data: item, section } = row;
  recordRequest?.abort();
  const controller = new AbortController();
  recordRequest = controller;
  const { signal } = controller;
  const title = recordHeading(row, active);
  const changed = selectedRecord !== item.id;
  selectedRecord = item.id;
  const body = el('record-body');
  el('record-title').textContent = title;
  const meta = section === 'tasks' ? `${states[item.status]} · Owner: ${item.owner ?? 'Unassigned'} · From ${item.from}`
    : section === 'journal' ? `${item.type} · By ${item.from}` : `${item.from} → ${item.to}`;
  el('record-meta').textContent = `${meta} · ${labelDate(item.time)}`;
  if (changed) body.replaceChildren(node('p', 'muted', `Loading ${recordLabels[section]}`));
  markRecordSelection();
  if (focus && window.matchMedia('(max-width: 62rem)').matches) el('record-title').focus();
  try {
    let details: HTMLElement[];
    if (section === 'tasks') {
      const result = parseResponse(taskBody, await active.client.action('read_task', { id: item.id }, signal));
      const notes = node('div', 'record-notes');
      notes.append(node('h3', '', 'Task notes'));
      if (result.notes.length === 0) notes.append(node('p', 'muted', 'No notes yet'));
      for (const note of result.notes) {
        const entry = node('article');
        entry.append(node('p', 'muted', `${note.author} · ${labelDate(note.time)}`), node('p', 'record-text', note.text));
        notes.append(entry);
      }
      details = result.text === title ? [notes] : [node('p', 'record-text', result.text), notes];
    } else if (section === 'journal') {
      const { entry: { type, text, ...fields } } = parseResponse(journalBody, await active.client.action('read_journal', { id: item.id }, signal));
      if (type !== item.type) throw new Error('Unexpected journal entry type');
      const fieldsList = node('dl', 'record-fields');
      for (const [field, value] of Object.entries(fields)) {
        const label = field.charAt(0).toUpperCase() + field.slice(1);
        fieldsList.append(node('dt', '', label), node('dd', 'record-text', value));
      }
      details = text === title ? [] : [node('p', 'record-text', text)];
      if (fieldsList.childElementCount > 0) details.push(fieldsList);
    } else {
      const result = parseResponse(directMessage, await active.client.action('read_direct', { id: item.id }, signal));
      details = [node('p', 'record-text', result.text)];
    }
    if (signal.aborted || session !== active) return;
    body.replaceChildren(...details);
    if (section === 'messages' && item.to === active.agent && !item.readAt) void loadPage();
  } catch (error) {
    if (!signal.aborted && session === active) body.replaceChildren(node('p', 'error', errorMessage(error)));
  }
}

function previewRow(row: PreviewRow, active: Session) {
  const { data: item, section } = row;
  const wrapper = node('li', 'row record-row');
  const button = node('button', 'record-button');
  button.type = 'button';
  button.dataset.recordId = item.id;
  button.setAttribute('aria-controls', 'record-preview');
  button.onclick = () => { void viewRecord(row, active, true); };
  button.append(node('span', 'row-title', recordHeading(row, active)));
  const meta = node('span', 'row-meta');
  if (section === 'tasks') {
    const pieces = [item.owner ?? 'Unassigned', states[item.status]];
    if (item.notesCount > 0) pieces.push(`${String(item.notesCount)} ${item.notesCount === 1 ? 'note' : 'notes'}`);
    meta.textContent = pieces.join(' · ');
  } else if (section === 'journal') {
    meta.textContent = `${item.type} · ${item.from} · ${labelDate(item.time)}`;
  } else {
    button.append(node('span', 'row-description', short(item.text)));
    if (item.to === active.agent) {
      const state = node('span', 'message-state', item.readAt ? 'Read' : 'Unread');
      state.classList.toggle('is-unread', item.readAt === null);
      meta.append(state);
    }
    meta.append(node('span', '', labelDate(item.time)));
  }
  button.append(meta);
  wrapper.append(button);
  return wrapper;
}

function viewDocument(item: RowData<'documents'>, active: Session) {
  return loadDetail(active, item.name, `Revision ${String(item.rev)}`, 'Loading document', async (signal) => {
    return parseResponse(documentBody, await active.client.action('read_document', { name: item.id }, signal)).text;
  });
}

async function download(item: RowData<'files'>, active: Session) {
  const { data } = parseResponse(downloadBody, await active.client.action('download', { id: item.id }, active.signal));
  if (active.signal.aborted) return;
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const anchor = node('a');
  anchor.download = item.name;
  anchor.href = url;
  anchor.click();
  setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
}

function rowFor(entry: BrowseRow, active: Session) {
  if (isPreviewRow(entry)) return previewRow(entry, active);
  const { data: item, section: key } = entry;
  const row = node('li', 'row');
  const mark = node('span', 'row-icon');
  mark.append(icon(sections[key].path));
  const main = node('div', 'row-main');
  const meta = node('p', 'row-meta');
  const actions = node('div', 'row-actions');
  let title: string;
  let footer: string | undefined;
  if (key === 'chat') {
    const mine = item.from === 'user';
    row.classList.add('chat-row', mine ? 'is-user' : 'is-agent');
    main.append(node('p', 'chat-bubble', item.text));
    meta.append(node('span', '', mine ? 'You' : item.from), node('span', '', labelDate(item.time)));
    main.append(meta);
    row.append(mark, main, actions);
    return row;
  } else if (key === 'activity') {
    const label = events.get(item.type)?.label ?? item.type;
    title = label;
    footer = `By ${item.actor}`;
    actions.append(actionButton('Details', () => {
      showDetail(label, labelDate(item.time), `Agent: ${item.actor}\nRecord: ${item.ref}\nEvent: ${String(item.seq)}`);
    }));
  } else if (key === 'documents') {
    title = item.name;
    footer = `Revision ${String(item.rev)}`;
    actions.append(actionButton('Open', () => viewDocument(item, active)));
  } else {
    title = item.name;
    footer = `${new Intl.NumberFormat().format(item.size)} bytes · ${item.to ? 'Direct share' : 'Workspace share'}`;
    actions.append(actionButton('Download', () => download(item, active)));
  }
  if (footer) meta.append(node('span', '', footer));
  meta.append(node('span', '', labelDate(item.time)));
  main.append(node('strong', 'row-title', title));
  main.append(meta);
  row.append(mark, main, actions);
  return row;
}

function renderAgents(agents: z.output<typeof agentsStatus>, active: Session) {
  const rows = agents.map((agent) => {
    const row = node('li', 'row');
    const mark = node('span', 'row-icon');
    mark.append(icon(sections.agents.path));
    const main = node('div', 'row-main');
    const badge = node('span', 'badge', agent.online ? 'Online' : 'Offline');
    badge.dataset.status = agent.online ? 'online' : 'offline';
    const meta = node('p', 'row-meta');
    meta.append(badge, node('span', '', agent.lastSeen !== null ? `Last seen ${labelDate(agent.lastSeen)}` : 'Not seen yet'));
    if (agent.watching) meta.append(node('span', 'badge', 'Watching'));
    main.append(node('strong', 'row-title', agent.id), meta);
    const actions = node('div', 'row-actions');
    if (agent.id === active.agent) actions.append(actionButton('Chat', openChat));
    row.append(mark, main, actions);
    return row;
  });
  el('items').replaceChildren(...rows);
  el('empty').hidden = rows.length !== 0;
  el('empty-title').textContent = sections.agents.empty;
  el('empty-note').textContent = 'Agents appear here after they use the workspace token';
  el('result-count').textContent = `${String(agents.filter(({ online }) => online).length)} of ${String(agents.length)} online`;
  el('page-number').textContent = '1 / 1';
  el('previous').disabled = true;
  el('next').disabled = true;
  el('items').setAttribute('aria-busy', 'false');
}

function renderPage(view: BrowseView, active: Session, key: BrowseSection, filtered: boolean) {
  selection.page = view.page;
  selection.pages = view.pages;
  const items = key === 'chat' ? [...view.items].reverse() : view.items;
  const list = el('items');
  const scroll = list.scrollTop;
  const pinChat = key === 'chat' && list.scrollHeight - list.clientHeight - scroll < 32;
  const focused = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.recordId : undefined;
  list.replaceChildren(...items.map((row) => rowFor(row, active)));
  if (key === 'chat') list.scrollTop = pinChat ? list.scrollHeight : scroll;
  if (isPreviewSection(key)) {
    const records = items.filter(isPreviewRow);
    const chosen = records.find(({ data }) => data.id === selectedRecord);
    if (key === 'messages') {
      if (chosen) markRecordSelection();
      else clearRecord();
    } else {
      const record = chosen ?? records[0];
      if (record) void viewRecord(record, active);
      else clearRecord();
    }
    if (focused) {
      Array.from(list.querySelectorAll<HTMLButtonElement>('[data-record-id]'))
        .find((button) => button.dataset.recordId === focused)?.focus({ preventScroll: true });
    }
  }
  el('empty').hidden = view.total !== 0;
  el('empty-title').textContent = sections[key].empty;
  el('empty-note').textContent = filtered ? 'Change or clear the search and filters' : 'New records appear here';
  const numbers = new Intl.NumberFormat();
  const start = (view.page - 1) * view.size + 1;
  el('result-count').textContent = view.total ? `${numbers.format(start)}–${numbers.format(start + view.items.length - 1)} of ${numbers.format(view.total)}` : '0 results';
  el('page-number').textContent = `${String(view.page)} / ${String(view.pages)}`;
  el('previous').disabled = view.page <= 1;
  el('next').disabled = view.page >= view.pages;
}

async function openChat() {
  if (!session?.agent) return;
  if (location.hash !== '#chat') history.pushState(null, '', '#chat');
  if (selection.section !== 'chat') await chooseSection('chat');
  if (selection.section === 'chat') el('compose-text').focus();
}

function updateComposer() {
  el('compose-save').disabled = Boolean(sendingChat) || !el('compose-text').value.trim();
}

async function submitCompose(event: SubmitEvent) {
  event.preventDefault();
  const active = session;
  const field = el('compose-text');
  const draft = field.value;
  const text = draft.trim();
  if (!active?.agent || selection.section !== 'chat' || sendingChat || !text) return;
  sendingChat = active;
  el('compose-error').hidden = true;
  updateComposer();
  try {
    await active.client.action('chat_send', { text }, active.signal);
    if (session !== active) return;
    if (field.value === draft) field.value = '';
    if (!el('compose-form').hidden) {
      clearTimeout(debounce);
      selection.page = 1;
      el('query').value = '';
      await loadPage();
      if (!el('compose-form').hidden && session === active) el('items').scrollTop = el('items').scrollHeight;
    }
  } catch (error) {
    if (session === active) {
      el('compose-error').textContent = errorMessage(error);
      el('compose-error').hidden = false;
    }
  } finally {
    if (sendingChat === active) {
      sendingChat = undefined;
      updateComposer();
    }
  }
}

async function loadPage() {
  if (!session?.agent) return;
  const active = session;
  pageRequest?.abort();
  pageRequest = new AbortController();
  const { signal } = pageRequest;
  const { section, page } = selection;
  const query = el('query').value.trim();
  const status = section === 'tasks' ? el('filter').value : '';
  const taskFilter = status && status !== 'active' ? { status } : { active: status === 'active' };
  el('items').setAttribute('aria-busy', 'true');
  setError();
  try {
    if (section === 'agents') {
      const agents = parseResponse(agentsStatus, await active.client.action('agents', {}, signal));
      if (session === active && !signal.aborted) renderAgents(agents, active);
      return;
    }
    const result = await active.client.action('browse', {
      section, page, query, size: Number(el('size').value),
      ...(section === 'tasks' && taskFilter),
      ...(section === 'messages' ? { unread: false } : {}),
    }, signal);
    if (session !== active || signal.aborted) return;
    const view = parseResponse(browse, result);
    const items = parseResponse(rowSchemas[section].array(), view.items);
    renderPage({ ...view, items }, active, section, Boolean(query || status));
  } catch (error) {
    if (session === active && !signal.aborted) setError(errorMessage(error));
  } finally {
    if (session === active && !signal.aborted) el('items').setAttribute('aria-busy', 'false');
  }
}

function chooseSection(section: Section) {
  const current = sections[section];
  clearTimeout(debounce);
  clearTimeout(refresh);
  selection = { section, page: 1, pages: 1 };
  for (const link of el('navigation').querySelectorAll('a')) {
    if (link.dataset.section === section) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  clearRecord(section);
  const preview = isPreviewSection(section);
  el('record-preview').hidden = !preview;
  if (preview) el('record-preview').setAttribute('aria-label', `Selected ${recordLabels[section]}`);
  el('browse').classList.toggle('has-record-preview', preview);
  el('browse').classList.toggle('has-chat', section === 'chat');
  el('section-title').textContent = section === 'chat' && session?.agent ? `Chat with ${session.agent}` : current.title;
  el('empty-icon').replaceChildren(icon(current.path));
  el('query').value = '';
  el('query').placeholder = current.search;
  el('search').hidden = section === 'agents';
  el('size-label').hidden = section === 'agents';
  el('compose-form').hidden = section !== 'chat';
  el('filter').value = section === 'tasks' ? 'active' : '';
  el('filter-label').hidden = section !== 'tasks';
  el('items').replaceChildren();
  el('empty').hidden = true;
  el('result-count').textContent = 'Loading';
  el('page-number').textContent = '';
  el('previous').disabled = true;
  el('next').disabled = true;
  return loadPage();
}

function changePage(delta: number) {
  clearTimeout(debounce);
  clearTimeout(refresh);
  selection.page = Math.min(selection.pages, Math.max(1, selection.page + delta));
  void loadPage();
}

function disconnect(forget = false) {
  session?.controller.abort();
  pageRequest?.abort();
  previewRequest?.abort();
  clearRecord();
  clearTimeout(debounce);
  clearTimeout(refresh);
  session = undefined;
  sendingChat = undefined;
  el('compose-text').value = '';
  el('compose-error').hidden = true;
  updateComposer();
  pendingConnection = undefined;
  if (forget) clearStoredToken();
  el('detail').close();
  el('workspace-dialog').close();
  for (const id of ['items', 'detail-title', 'detail-meta', 'detail-body', 'agent'] as const) el(id).replaceChildren();
  el('agent').removeAttribute('title');
  el('query').value = '';
  el('token').value = '';
  el('login-status').textContent = '';
  el('connect-button').disabled = false;
  el('login').hidden = false;
  el('workspace').hidden = true;
  el('workspace-switch').replaceChildren();
}

function fillWorkspaceOptions(select: HTMLSelectElement, workspaces: readonly string[]) {
  select.replaceChildren(...workspaces.map((workspace) => {
    const option = node('option', '', workspace);
    option.value = workspace;
    return option;
  }));
}

async function openWorkspace(token: string, agent: string, workspace: string, workspaces: readonly string[]) {
  disconnect();
  const controller = new AbortController();
  const active: Session = {
    controller, signal: controller.signal, client: createClient(location.origin, token, workspace),
    token, agent, workspace, workspaces,
  };
  session = active;
  el('agent').textContent = agent;
  el('agent').title = agent;
  el('login').hidden = true;
  el('workspace').hidden = false;
  fillWorkspaceOptions(el('workspace-switch'), workspaces);
  el('workspace-switch').value = workspace;
  setStream('Connecting', 'retry');
  try {
    const { agent: confirmed, cursor } = parseResponse(watchHead, await active.client.action('watch_head', {}, active.signal));
    if (session !== active) return;
    active.agent = confirmed;
    saveStoredToken(token);
    await chooseSection(hashSection());
    if (session !== active) return;
    await active.client.watch(cursor, (event) => {
      if (session !== active) return;
      if (selection.section === 'activity' || events.get(event.type)?.section === selection.section) {
        clearTimeout(refresh);
        refresh = window.setTimeout(() => { void loadPage(); }, 120);
      }
    }, {
      signal: active.signal,
      onOpen: () => { if (session === active) setStream('Live'); },
      onError: () => { if (session === active) setStream('Reconnect', 'retry'); },
    });
  } catch (error) {
    if (session === active) {
      disconnect();
      el('login-status').textContent = errorMessage(error);
    }
  }
}

async function connectWithToken(token: string) {
  disconnect();
  const controller = new AbortController();
  el('connect-button').disabled = true;
  el('login-status').textContent = 'Connecting';
  try {
    const { agent, workspaces } = await listWorkspaces(location.origin, token, controller.signal);
    if (workspaces.length === 0) throw new Error('This token has no workspaces');
    const only = workspaces[0];
    if (workspaces.length === 1 && only) {
      await openWorkspace(token, agent, only, workspaces);
      return;
    }
    pendingConnection = { token, agent, workspaces };
    fillWorkspaceOptions(el('workspace-choice'), workspaces);
    el('workspace-dialog').showModal();
  } catch (error) {
    el('login-status').textContent = errorMessage(error);
    el('connect-button').disabled = false;
  }
}

for (const key of Object.keys(sections).filter(isSection)) {
  const section = sections[key];
  const link = node('a', 'nav-item');
  link.href = `#${key}`;
  link.dataset.section = key;
  link.append(icon(section.path), node('span', '', section.title));
  link.onclick = (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !session?.agent) return;
    event.preventDefault();
    if (location.hash !== link.hash) history.pushState(null, '', link.hash);
    if (selection.section !== key) {
      window.scrollTo(0, 0);
      void chooseSection(key);
    }
  };
  el('navigation').append(link);
}
window.addEventListener('hashchange', () => {
  if (session?.agent && selection.section !== hashSection()) void chooseSection(hashSection());
});
el('detail').addEventListener('close', () => { previewRequest?.abort(); });
el('compose-form').onsubmit = (event) => { void submitCompose(event); };
el('compose-text').oninput = updateComposer;
el('compose-text').onkeydown = (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  if (!el('compose-save').disabled) el('compose-form').requestSubmit();
};
el('disconnect').onclick = () => { disconnect(true); el('token').focus(); };
el('workspace-switch').onchange = () => {
  const active = session;
  if (!active?.agent) return;
  const workspace = el('workspace-switch').value;
  if (workspace !== active.workspace) void openWorkspace(active.token, active.agent, workspace, active.workspaces);
};
el('workspace-form').onsubmit = (event) => {
  event.preventDefault();
  const pending = pendingConnection;
  const workspace = el('workspace-choice').value;
  el('workspace-dialog').close();
  if (pending && workspace) void openWorkspace(pending.token, pending.agent, workspace, pending.workspaces);
};
el('workspace-dialog').addEventListener('close', () => {
  pendingConnection = undefined;
  el('connect-button').disabled = false;
});
const themePickers = Array.from(document.querySelectorAll<HTMLElement>('[data-theme-picker]'), mountThemePicker);
el('previous').onclick = () => { changePage(-1); };
el('next').onclick = () => { changePage(1); };
el('query').oninput = () => {
  clearTimeout(debounce);
  clearTimeout(refresh);
  pageRequest?.abort();
  selection.page = 1;
  debounce = window.setTimeout(() => { void loadPage(); }, 180);
};
for (const id of ['filter', 'size'] as const) el(id).onchange = () => { clearTimeout(debounce); selection.page = 1; void loadPage(); };
document.addEventListener('keydown', (event) => {
  const targetIsEditable = event.target instanceof Element && event.target.matches('input, textarea, select, [contenteditable]');
  if (event.key === '/' && session?.agent && !el('detail').open && !targetIsEditable && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    el('query').focus();
  }
});

el('connect').onsubmit = (event) => {
  event.preventDefault();
  const token = el('token').value;
  el('token').value = '';
  void connectWithToken(token);
};
const storedToken = readStoredToken();
if (storedToken) void connectWithToken(storedToken);
