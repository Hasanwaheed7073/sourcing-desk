// Persistence. Uses chrome.storage.local inside the extension and falls back to
// localStorage when the panel is opened as a plain page (development preview).
const KEY = 'sourcingDesk.v1';
const hasChrome = typeof chrome !== 'undefined' && !!chrome.storage?.local;

const EMPTY = () => ({ clients: [], activeId: null });

export async function load() {
  let raw;
  if (hasChrome) raw = (await chrome.storage.local.get(KEY))[KEY];
  else {
    try { raw = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { raw = null; }
  }
  const state = raw && Array.isArray(raw.clients) ? raw : EMPTY();
  state.clients.forEach(prune);
  return state;
}

export async function save(state) {
  if (hasChrome) await chrome.storage.local.set({ [KEY]: state });
  else localStorage.setItem(KEY, JSON.stringify(state));
}

export function newClient(name) {
  return {
    id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: name || 'New client',
    gptUrl: '',
    dailyTarget: 10,
    profile: null,
    profileUpdatedAt: null,
    customSearches: [],
    jobs: [],
    runs: {},
    seq: 1,
    activeSearchId: null,
    createdAt: Date.now(),
  };
}

// Keep storage small: drop long descriptions of jobs older than two weeks and old run logs.
function prune(client) {
  const cutoff = Date.now() - 14 * 864e5;
  for (const j of client.jobs || []) {
    if (j.capturedAt < cutoff && j.description) j.description = '';
  }
  const days = Object.keys(client.runs || {}).sort();
  for (const d of days.slice(0, Math.max(0, days.length - 30))) delete client.runs[d];
}
