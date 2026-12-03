import { createClient } from './watcher.mjs';

const sections = {
  tasks: { title: 'Tasks', label: 'SHARED WORK', description: 'Review work, check its status, and find the next task', search: 'Search tasks', empty: 'No task matches this view', path: 'M8 5h12M8 12h12M8 19h12M3 5h1M3 12h1M3 19h1' },
  messages: { title: 'Direct messages', label: 'AGENT MAIL', description: 'Messages that agents exchanged; this view is read-only', search: 'Search messages or agent names', empty: 'No messages to show', path: 'M4 5h16v10H9l-5 4zm4 4h8m-8 3h5' },
  chat: { title: 'Chat', label: 'WITH YOUR AGENT', description: 'Private conversation between you and this agent', search: 'Search the chat', empty: 'No messages yet', path: 'M4 5h16v9H9l-5 4zm4 4h8m-8 3h5' },
  memory: { title: 'Private memory', label: 'PERSONAL NOTES', description: 'Notes that only this agent can read', search: 'Search notes', empty: 'No notes to show', path: 'M5 4h14v16H5zM9 8h6m-6 4h6m-6 4h4' },
  activity: { title: 'Activity', label: 'EVENT LOG', description: 'Recent changes, with the agent and time for each event', search: 'Search by agent, event, or ID', empty: 'No events to show', path: 'M3 12h5l3-6 3 12 3-6h4' },
  documents: { title: 'Documents', label: 'SHARED REFERENCE', description: 'Workspace instructions and published skills', search: 'Search names or document text', empty: 'No documents to show', path: 'M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6' },
  files: { title: 'Files', label: 'FILE EXCHANGE', description: 'Files that agents shared with this workspace or with you', search: 'Search file names or agent names', empty: 'No files to show', path: 'M3 7h7l2 2h9v10H3zM3 7V5h7l2 2h7v2' },
  agents: { title: 'Agents', label: 'TEAM PRESENCE', description: 'Configured agents, their online state, and the last time each was seen', search: '', empty: 'No agents are configured', path: 'M16 20v-1.5a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4V20M9.5 10.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M17 11a3 3 0 1 0 0-6M21 20v-1.5a4 4 0 0 0-3-3.87' },
};
const states = { todo: 'To do', doing: 'In progress', done: 'Done' };
const eventNames = { task: 'Task update', direct: 'Direct message', chat: 'Chat message', memory: 'Memory note', document: 'Document update', file: 'File shared', watch: 'Watcher update' };
const relevantSection = { task: 'tasks', direct: 'messages', chat: 'chat', memory: 'memory', document: 'documents', file: 'files' };
const TOKEN_KEY = 'mcp-thing.token';
const TOKEN_TTL = 30 * 24 * 60 * 60 * 1000;
const el = (id) => document.getElementById(id);
const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let session;
let debounce;
let refresh;
let pageRequest;
let previewRequest;
let composeState;
let selection = { section: 'tasks', page: 1, pages: 1 };

function readStoredToken() {
  try {
    const stored = JSON.parse(localStorage.getItem(TOKEN_KEY));
    if (stored?.token && stored.expires > Date.now()) return stored.token;
  } catch { /* a malformed or unavailable store behaves as empty */ }
  clearStoredToken();
  return undefined;
}
function saveStoredToken(token) {
  try { localStorage.setItem(TOKEN_KEY, JSON.stringify({ token, expires: Date.now() + TOKEN_TTL })); }
  catch { /* private browsing may refuse storage; the session still works */ }
}
function clearStoredToken() {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* no store to clear */ }
}

function node(tag, name, text) {
  const item = document.createElement(tag);
  if (name) item.className = name;
  if (text !== undefined) item.textContent = text;
  return item;
}

function icon(path) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) {
    svg.setAttribute(key, value);
  }
  const shape = document.createElementNS(svg.namespaceURI, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}

function labelDate(time) { return stamp.format(time); }
function setStream(text, state = 'live') { el('stream').textContent = text; el('stream').dataset.state = state; }
function setError(text) { el('error').textContent = text ?? ''; el('error').hidden = !text; }
function hashSection() {
  const section = location.hash.slice(1);
  return Object.hasOwn(sections, section) ? section : 'tasks';
}

function short(text, count = 130) {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > count ? `${flat.slice(0, count - 1)}…` : flat;
}

function actionButton(text, run) {
  const button = node('button', 'quiet', text);
  button.type = 'button';
  button.onclick = async () => {
    try { await run(); }
    catch (error) { if (error?.name !== 'AbortError' && session) setError(error.message); }
  };
  return button;
}

function showDetail(title, meta, body) {
  el('detail-title').textContent = title;
  el('detail-meta').textContent = meta;
  el('detail-body').textContent = body;
  if (!el('detail').open) el('detail').showModal();
}

async function viewDocument(item, active) {
  previewRequest?.abort();
  previewRequest = new AbortController();
  const { signal } = previewRequest;
  showDetail(item.name, `Revision ${item.rev}`, 'Loading document');
  try {
    const result = await active.client.action('read_document', { name: item.id }, signal);
    if (!signal.aborted && el('detail').open && session === active) el('detail-body').textContent = result.text;
  } catch (error) {
    if (!signal.aborted && el('detail').open && session === active) el('detail-body').textContent = error.message;
  }
}

async function download(item, active) {
  const { data } = await active.client.action('download', { id: item.id }, active.signal);
  if (active.signal.aborted) return;
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const anchor = node('a');
  anchor.download = item.name;
  anchor.href = url;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function rowFor(item, active, key) {
  const row = node('li', 'row');
  const mark = node('span', 'row-icon');
  mark.append(icon(sections[key].path));
  const main = node('div', 'row-main');
  const meta = node('p', 'row-meta');
  const actions = node('div', 'row-actions');
  let title;
  let excerpt;
  let footer;
  if (key === 'chat') {
    const mine = item.from === 'user';
    row.classList.add('chat-row', mine ? 'is-user' : 'is-agent');
    main.append(node('p', 'chat-bubble', item.text));
    if (item.editedAt) {
      const badge = node('span', 'badge', 'Edited');
      badge.dataset.status = 'edited';
      meta.append(badge);
    }
    meta.append(node('span', '', mine ? 'You' : item.from), node('span', '', labelDate(item.time)));
    main.append(meta);
    if (mine) actions.append(actionButton('Edit', () => openCompose({ mode: 'chat-edit', id: item.id, rev: item.rev, text: item.text })));
    row.append(mark, main, actions);
    return row;
  } else if (key === 'tasks') {
    title = short(item.text);
    const badge = node('span', 'badge', states[item.status] ?? item.status);
    badge.dataset.status = item.status;
    meta.append(badge);
    footer = `From ${item.from}`;
    actions.append(actionButton('View', () => showDetail('Task', `${states[item.status]} · ${item.from}`, item.text)));
  } else if (key === 'messages') {
    title = item.from === active.agent ? `To ${item.to}` : `From ${item.from}`;
    excerpt = item.text;
    if (item.editedAt) {
      const badge = node('span', 'badge', 'Edited');
      badge.dataset.status = 'edited';
      meta.append(badge);
    }
    actions.append(actionButton('Read', () => showDetail('Direct message', `${item.from} → ${item.to}`, item.text)));
  } else if (key === 'memory') {
    title = short(item.text);
    footer = 'Private note';
    actions.append(actionButton('Read', () => showDetail('Private note', labelDate(item.time), item.text)));
  } else if (key === 'activity') {
    title = eventNames[item.type] ?? item.type;
    footer = `By ${item.actor}`;
    actions.append(actionButton('Details', () => showDetail(title, labelDate(item.time), `Agent: ${item.actor}\nRecord: ${item.ref}\nEvent: ${item.seq}`)));
  } else if (key === 'documents') {
    title = item.name;
    footer = `Revision ${item.rev}`;
    actions.append(actionButton('Open', () => viewDocument(item, active)));
  } else {
    title = item.name;
    footer = `${new Intl.NumberFormat().format(item.size)} bytes · ${item.to ? 'Direct share' : 'Workspace share'}`;
    actions.append(actionButton('Download', () => download(item, active)));
  }
  if (footer) meta.append(node('span', '', footer));
  meta.append(node('span', '', labelDate(item.time)));
  main.append(node('strong', 'row-title', title));
  if (excerpt) main.append(node('p', 'row-description', excerpt));
  main.append(meta);
  row.append(mark, main, actions);
  return row;
}

function renderAgents(agents, active) {
  const rows = agents.map((agent) => {
    const row = node('li', 'row');
    const mark = node('span', 'row-icon');
    mark.append(icon(sections.agents.path));
    const main = node('div', 'row-main');
    const badge = node('span', 'badge', agent.online ? 'Online' : 'Offline');
    badge.dataset.status = agent.online ? 'online' : 'offline';
    const meta = node('p', 'row-meta');
    meta.append(badge, node('span', '', agent.lastSeen ? `Last seen ${labelDate(agent.lastSeen)}` : 'Not seen yet'));
    if (agent.watching) meta.append(node('span', 'badge', 'Watching'));
    main.append(node('strong', 'row-title', agent.id), meta);
    const actions = node('div', 'row-actions');
    if (agent.id === active.agent) actions.append(actionButton('Chat', () => openCompose({ mode: 'chat' })));
    row.append(mark, main, actions);
    return row;
  });
  el('items').replaceChildren(...rows);
  el('empty').hidden = rows.length !== 0;
  el('empty-title').textContent = sections.agents.empty;
  el('empty-note').textContent = 'Agents appear here after they use the workspace token';
  el('result-count').textContent = `${agents.filter(({ online }) => online).length} of ${agents.length} online`;
  el('page-number').textContent = '1 / 1';
  el('previous').disabled = true;
  el('next').disabled = true;
  el('items').setAttribute('aria-busy', 'false');
}

function renderPage(view, active, key, filtered) {
  selection.page = view.page;
  selection.pages = view.pages;
  el('items').replaceChildren(...view.items.map((row) => rowFor(row, active, key)));
  el('empty').hidden = view.total !== 0;
  el('empty-title').textContent = sections[key].empty;
  el('empty-note').textContent = filtered ? 'Change or clear the search and filters' : 'New records appear here';
  const numbers = new Intl.NumberFormat();
  const start = (view.page - 1) * view.size + 1;
  el('result-count').textContent = view.total ? `${numbers.format(start)}–${numbers.format(start + view.items.length - 1)} of ${numbers.format(view.total)}` : '0 results';
  el('page-number').textContent = `${view.page} / ${view.pages}`;
  el('previous').disabled = view.page <= 1;
  el('next').disabled = view.page >= view.pages;
}

function openCompose(options = {}) {
  const active = session;
  if (!active?.agent) return;
  composeState = options.mode === 'chat-edit'
    ? { mode: 'chat-edit', id: options.id, rev: options.rev }
    : { mode: 'chat' };
  el('compose-to-label').hidden = true;
  el('compose-to').disabled = true;
  el('compose-title').textContent = composeState.mode === 'chat-edit' ? 'Edit message' : `Chat with ${active.agent}`;
  el('compose-meta').textContent = composeState.mode === 'chat-edit' ? 'PRIVATE CHAT / EDIT' : 'PRIVATE CHAT';
  el('compose-save').textContent = composeState.mode === 'chat-edit' ? 'Save changes' : 'Send message';
  el('compose-text').value = options.text ?? '';
  el('compose-error').hidden = true;
  el('compose').showModal();
  el('compose-text').focus();
}

async function submitCompose(event) {
  event.preventDefault();
  const active = session;
  if (!active?.agent || !composeState) return;
  const text = el('compose-text').value.trim();
  if (!text) { el('compose-error').textContent = 'Write a message first'; el('compose-error').hidden = false; return; }
  el('compose-save').disabled = true;
  try {
    if (composeState.mode === 'chat-edit') {
      await active.client.action('edit_chat', { id: composeState.id, rev: composeState.rev, text }, active.signal);
    } else {
      await active.client.action('chat_send', { text }, active.signal);
    }
    if (session !== active) return;
    el('compose').close();
    if (selection.section === 'chat') await loadPage();
    else await chooseSection('chat');
  } catch (error) {
    if (session === active) { el('compose-error').textContent = error.message; el('compose-error').hidden = false; }
  } finally {
    el('compose-save').disabled = false;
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
  el('items').setAttribute('aria-busy', 'true');
  setError();
  try {
    if (section === 'agents') {
      const agents = await active.client.action('agents', {}, signal);
      if (session === active && !signal.aborted) renderAgents(agents, active);
      return;
    }
    const view = await active.client.action('browse', { section, page, query, size: Number(el('size').value), ...(status && { status }) }, signal);
    if (session === active && !signal.aborted) renderPage(view, active, section, Boolean(query || status));
  } catch (error) {
    if (session === active && !signal.aborted) setError(error.message);
  } finally {
    if (session === active && !signal.aborted) el('items').setAttribute('aria-busy', 'false');
  }
}

function chooseSection(section) {
  const current = sections[section];
  clearTimeout(debounce);
  clearTimeout(refresh);
  selection = { section, page: 1, pages: 1 };
  for (const link of el('navigation').children) {
    if (link.dataset.section === section) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  el('breadcrumb').textContent = current.title;
  el('section-title').textContent = current.title;
  el('section-label').textContent = current.label;
  el('section-description').textContent = current.description;
  el('section-icon').replaceChildren(icon(current.path));
  el('empty-icon').replaceChildren(icon(current.path));
  el('query').value = '';
  el('query').placeholder = current.search;
  el('search').hidden = section === 'agents';
  el('size-label').hidden = section === 'agents';
  el('compose-open').hidden = section !== 'chat';
  el('filter').value = '';
  el('filter-label').hidden = section !== 'tasks';
  el('items').replaceChildren();
  el('empty').hidden = true;
  el('result-count').textContent = 'Loading';
  el('page-number').textContent = '';
  el('previous').disabled = true;
  el('next').disabled = true;
  return loadPage();
}

function changePage(delta) {
  clearTimeout(debounce);
  clearTimeout(refresh);
  selection.page = Math.min(selection.pages, Math.max(1, selection.page + delta));
  void loadPage();
}

function disconnect(forget = false) {
  session?.controller.abort();
  pageRequest?.abort();
  previewRequest?.abort();
  clearTimeout(debounce);
  clearTimeout(refresh);
  session = undefined;
  composeState = undefined;
  if (forget) clearStoredToken();
  el('compose').close();
  el('detail').close();
  for (const id of ['items', 'detail-title', 'detail-meta', 'detail-body', 'agent']) el(id).replaceChildren();
  el('agent').removeAttribute('title');
  el('query').value = '';
  el('token').value = '';
  el('login-status').textContent = '';
  el('connect-button').disabled = false;
  el('login').hidden = false;
  el('workspace').hidden = true;
}

for (const [key, section] of Object.entries(sections)) {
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
el('detail').addEventListener('close', () => previewRequest?.abort());
el('compose-cancel').onclick = () => el('compose').close();
el('compose-form').onsubmit = submitCompose;
el('compose-open').onclick = () => openCompose({ mode: 'chat' });
el('disconnect').onclick = () => { disconnect(true); el('token').focus(); };
el('previous').onclick = () => changePage(-1);
el('next').onclick = () => changePage(1);
el('query').oninput = () => {
  clearTimeout(debounce);
  clearTimeout(refresh);
  pageRequest?.abort();
  selection.page = 1;
  debounce = setTimeout(loadPage, 180);
};
for (const id of ['filter', 'size']) el(id).onchange = () => { clearTimeout(debounce); selection.page = 1; void loadPage(); };
document.addEventListener('keydown', (event) => {
  if (event.key === '/' && session?.agent && !el('detail').open && !event.target.matches?.('input, textarea, select, [contenteditable]') && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    el('query').focus();
  }
});

async function connectWithToken(token, fromStore = false) {
  disconnect();
  const controller = new AbortController();
  const active = { controller, signal: controller.signal, client: createClient(location.origin, token) };
  session = active;
  el('connect-button').disabled = true;
  el('login-status').textContent = 'Connecting';
  try {
    const { agent, cursor } = await active.client.action('watch_head', {}, active.signal);
    if (session !== active) return;
    active.agent = agent;
    saveStoredToken(token);
    el('agent').textContent = agent;
    el('agent').title = agent;
    el('login').hidden = true;
    el('workspace').hidden = false;
    setStream('Connecting', 'retry');
    await chooseSection(hashSection());
    await active.client.watch(cursor, (event) => {
      if (session !== active) return;
      if (selection.section === 'activity' || relevantSection[event.type] === selection.section) {
        clearTimeout(refresh);
        refresh = setTimeout(loadPage, 120);
      }
    }, {
      signal: active.signal,
      onOpen: () => { if (session === active) setStream('Live'); },
      onError: () => { if (session === active) setStream('Reconnect', 'retry'); },
    });
  } catch (error) {
    if (session === active) {
      disconnect(fromStore);
      el('login-status').textContent = error.message;
    }
  }
}

el('connect').onsubmit = (event) => {
  event.preventDefault();
  const token = el('token').value;
  el('token').value = '';
  void connectWithToken(token);
};
const storedToken = readStoredToken();
if (storedToken) void connectWithToken(storedToken, true);
