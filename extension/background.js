import { load, save } from './lib/store.js';
import { emptySync } from './lib/sync.js';
import { runSync } from './lib/apply.js';
import { sweepRunning, sweepStep } from './lib/sweep.js';
import { refresh, ageWaiting } from './lib/gptmodel.js';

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
    // After an update, predictions and accuracy figures made by the older version are worked out
    // again, so what the brain reads is what this version would say. Saved with the first sync below.
    S.clients.forEach(refresh);
    S.clients.forEach((c) => ageWaiting(c)); // waiting jobs keep getting older
    // Saves, unless a side panel has opened since this tick began: from then on the panel
    // owns the data, and writing over it could undo something the user just did there.
    const keep = async () => { if (!(await panelOpen())) await save(S); };
    const synced = async () => {
      if (S.sync.url && S.sync.token) {
        try {
          const first = await runSync(S, false);
          // What the brain asked for is written down before it is acknowledged or acted on.
          // (Up to 0.4.2 it was first saved after a slice of work, so a sweep that had just
          // been started was lost if the worker stopped or a panel opened in between, while
          // the server went on showing it as running.)
          if (first.count) { await keep(); await runSync(S, false); }
        } catch (e) {
          S.sync.lastError = e.message;
        }
      }
      await keep();
    };
    await synced();
    // A sweep the brain asked for runs through in this one wake-up instead of one slice a
    // minute (Chrome gives a worker about five minutes per event). The sweep saves its own
    // progress as it goes and stops at once if a panel opens.
    const started = Date.now();
    const hooks = { save: keep, stop: panelOpen };
    while (S.clients.some(sweepRunning) && Date.now() - started < 240000) {
      await sweepStep(S.clients.find(sweepRunning), 25000, hooks);
      // A panel that opened meanwhile carries the sweep on from what was last saved.
      if (await panelOpen()) return;
      await synced();
    }
    if (await panelOpen()) return;
    const reload = S.sync.reloadWanted;
    S.sync.reloadWanted = false;
    await save(S);
    if (reload && !S.clients.some(sweepRunning)) chrome.runtime.reload();
  } catch (e) {
    console.error('Sourcing Desk: background tick failed', e);
  } finally { busy = false; }
});
// Also make sure the timer exists whenever the worker wakes for any reason.
chrome.alarms.get('brain-sync').then((a) => { if (!a) ensureAlarm(); });
