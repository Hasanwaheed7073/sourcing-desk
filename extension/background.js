import { load, save } from './lib/store.js';
import { emptySync } from './lib/sync.js';
import { runSync } from './lib/apply.js';
import { sweepRunning, sweepStep } from './lib/sweep.js';

// Clicking the toolbar icon opens the side panel so it stays beside LinkedIn / ChatGPT.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Alt+Shift+C: tell the open side panel to capture the job on the current tab.
chrome.commands.onCommand.addListener((command) => {
  if (command === 'capture-job') {
    chrome.runtime.sendMessage({ type: 'capture-job' }).catch(() => {});
  }
});

// ----- background sync with the brain connector -----
// While a side panel is open it owns the data and does the syncing itself. When no
// panel is open, this worker syncs on a timer so changes the brain makes (new
// searches, directives, jobs, verdicts) are already there when the panel next opens.
const panelOpen = async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length > 0;

const ensureAlarm = () => chrome.alarms.create('brain-sync', { periodInMinutes: 1 });
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

let busy = false; // true while an earlier timer tick is still working through a sweep

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'brain-sync') return;
  // An open panel owns the data. Its own timer can be slowed by Chrome, so nudge it every minute.
  if (await panelOpen()) { chrome.runtime.sendMessage({ type: 'sync-now' }).catch(() => {}); return; }
  if (busy) return;
  busy = true;
  try {
    const S = await load();
    S.sync = { ...emptySync(), ...(S.sync || {}) };
    const synced = async () => {
      if (!S.sync.url || !S.sync.token) return;
      try {
        const first = await runSync(S, false);
        // A second pass sends the acknowledgements and the updated snapshot straight away.
        if (first.count) await runSync(S, false);
      } catch (e) {
        S.sync.lastError = e.message;
      }
    };
    await synced();
    // A sweep the brain asked for runs through in this one wake-up instead of one slice a
    // minute (Chrome gives a worker about five minutes per event). Progress is saved and
    // reported after every slice, so nothing is lost if the worker is stopped part-way.
    const started = Date.now();
    while (S.clients.some(sweepRunning) && Date.now() - started < 240000) {
      await sweepStep(S.clients.find(sweepRunning), 30000);
      // A panel that opened meanwhile owns the data now and carries the sweep on by itself.
      if (await panelOpen()) return;
      await save(S);
      await synced();
    }
    const reload = S.sync.reloadWanted;
    S.sync.reloadWanted = false;
    if (!(await panelOpen())) await save(S);
    if (reload && !S.clients.some(sweepRunning)) chrome.runtime.reload();
  } finally { busy = false; }
});
// Also make sure the timer exists whenever the worker wakes for any reason.
chrome.alarms.get('brain-sync').then((a) => { if (!a) ensureAlarm(); });
