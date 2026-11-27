// Replays the background worker's one-minute tick with Chrome, the connector and LinkedIn
// faked. Run: node tools/test-background.mjs
// It lives in its own file because the extension modules decide at import time whether
// they are inside Chrome, so `chrome` has to exist before any of them is loaded.
import assert from 'node:assert/strict';

const KEY = 'sourcingDesk.v1';
const log = [];            // what happened, in order
let db = {};               // chrome.storage.local
let panel = false;         // is a side panel open?
let inbox = [];            // commands waiting on the connector server
let tick;                  // the alarm handler background.js registers
let searchesOpened = 0;
let openPanelAtSearch = 0; // 0 = never
const listeners = new Set();
const longJd = 'We are a B2B SaaS company. You will own the roadmap for our growth product, working with engineering and design. '
  + 'Requirements: 5+ years of experience in product management, strong SQL, A/B testing and stakeholder management. '
  + 'You will run discovery, write specs and report on outcomes every quarter to the leadership team.';
const card = (id, title) => ({ id: String(id), title, company: 'Co' + id, location: 'Austin, TX', postedText: '2 hours ago' });

globalThis.chrome = {
  sidePanel: { setPanelBehavior: async () => {} },
  commands: { onCommand: { addListener() {} } },
  runtime: {
    getContexts: async () => (panel ? [{}] : []),
    sendMessage: async () => {},
    onInstalled: { addListener() {} }, onStartup: { addListener() {} },
    getManifest: () => ({ version: 'test' }),
    reload: () => log.push('reload'),
  },
  alarms: { create() {}, get: async () => ({}), onAlarm: { addListener: (fn) => { tick = fn; } } },
  storage: { local: {
    get: async (k) => ({ [k]: db[k] === undefined ? undefined : structuredClone(db[k]) }),
    set: async (o) => {
      db = { ...db, ...structuredClone(o) };
      const c = db[KEY].clients[0];
      log.push(`save sweep=${c.sweep?.status || 'none'} searchesLeft=${c.sweep?.queue.length ?? '-'} jobs=${c.jobs.length} acks=${db[KEY].sync.ack.length} panel=${panel}`);
    },
  } },
  tabs: {
    create: async () => ({ id: 7 }), get: async () => ({ id: 7 }), remove: async () => {},
    update: async (id, info) => {
      if (/jobs\/search/.test(info.url)) { searchesOpened++; if (searchesOpened === openPanelAtSearch) panel = true; }
      queueMicrotask(() => [...listeners].forEach((l) => l(7, { status: 'complete' })));
    },
    onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
  },
  scripting: { executeScript: async ({ func }) => [{ result: func.name === 'extractCards'
    ? { cards: [card(searchesOpened * 10 + 1, 'Senior Product Manager'), card(searchesOpened * 10 + 2, 'Product Owner')], signedOut: false, place: 'United States' } : null }] },
};
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/sync')) {
    const body = JSON.parse(init.body);
    inbox = inbox.filter((m) => !body.ack.includes(m.id));
    log.push(`sync acks=${body.ack.length} pushed=${body.clients ? 'yes' : 'no'}`);
    return { ok: true, status: 200, json: async () => ({ ok: true, inbox }) };
  }
  return { ok: true, status: 200, text: async () => `<div class="show-more-less-html__markup">${longJd} ${longJd}</div>` };
};

const { normalizeProfile } = await import('../extension/lib/profile.js');
const { newClient } = await import('../extension/lib/store.js');
const { pace } = await import('../extension/lib/sweep.js');
await import('../extension/background.js');
pace.scale = 0;
assert.equal(typeof tick, 'function', 'background.js registers its timer handler');

function reset() {
  const c = newClient('Dana Reyes');
  c.profile = normalizeProfile({ titles: { core: ['Senior Product Manager'], adjacent: ['Product Owner'], stretch: ['Group Product Manager'] }, locations: [{ name: 'Austin, TX' }] });
  db = { [KEY]: { clients: [c], activeId: c.id, sync: { url: 'https://connector.test', token: 't', ack: [], applied: [], lastSync: 0, lastError: '' } } };
  inbox = [{ id: 'cmd1', clientId: c.id, type: 'sweep', payload: {}, at: Date.now() }];
  log.length = 0; panel = false; searchesOpened = 0; openPanelAtSearch = 0;
  return c;
}
const stored = () => db[KEY].clients[0];

// 1. The brain starts a sweep while no panel is open: it is written down before it is
//    acknowledged, and it runs to the end inside this one tick.
reset();
await tick({ name: 'brain-sync' });
const firstSave = log.findIndex((l) => l.startsWith('save'));
const ackSent = log.findIndex((l) => l.startsWith('sync acks=1'));
assert.match(log[firstSave], /save sweep=running searchesLeft=3 jobs=0 acks=1/, 'the started sweep and the pending acknowledgement are saved first');
assert.ok(firstSave < ackSent, 'saved before the server is told the command was applied:\n' + log.join('\n'));
assert.equal(stored().sweep.status, 'done');
assert.equal(stored().jobs.length, 6, 'two roles from each of the three searches');
assert.ok(stored().jobs.every((j) => j.description.length > 300));
assert.equal(inbox.length, 0);
console.log('ok  a sweep started by the brain is saved before it is acknowledged, then runs to the end');

// 2. Tonight's failure: a side panel opens while the worker is part-way through. The worker
//    stops at once and writes nothing more, and the sweep is still there for the panel to carry on.
reset();
openPanelAtSearch = 2;
await tick({ name: 'brain-sync' });
assert.equal(stored().sweep.status, 'running', 'the sweep must not be lost:\n' + log.join('\n'));
assert.ok(stored().sweep.queue.length <= 2 && db[KEY].sync.applied.includes('cmd1'));
assert.ok(!log.some((l) => l.startsWith('save') && l.endsWith('panel=true')), 'nothing is written over the panel\'s data once it is open');
assert.equal(searchesOpened, 2, 'the worker stops after the search it was in the middle of');
console.log('ok  a panel opening mid-sweep takes over without the sweep being lost');

// 3. With a panel already open the worker only nudges it and touches nothing.
reset();
panel = true;
await tick({ name: 'brain-sync' });
assert.deepEqual(log, []);
assert.equal(inbox.length, 1);
console.log('ok  an open panel is left in charge\n\nbackground test passed');
