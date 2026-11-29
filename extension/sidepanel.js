import { load, save, newClient } from './lib/store.js';
import { normalizeProfile, readReply } from './lib/profile.js';
import { parsePosted, canonicalUrl, findDuplicate } from './lib/score.js';
import { buildPlaybook, searchStats, GROUPS } from './lib/playbook.js';
import { intakePrompt, vetPrompt, refinePrompt, brainBrief, scoringPrompt, correctionPrompt } from './lib/prompts.js';
import { extractJob } from './lib/extract.js';
import { emptySync, newToken, museSetupMessage, baseUrl } from './lib/sync.js';
import { applyParts, runSync } from './lib/apply.js';
import { startSweep, sweepRunning, sweepStep, badDescription } from './lib/sweep.js';
import { screenJob, rescore, exportModel, modelAsk, drifting, overfit, refresh, ageWaiting } from './lib/gptmodel.js';

const inExtension = typeof chrome !== 'undefined' && !!chrome.tabs;
const BATCH = 6;

let S = { clients: [], activeId: null };
const V = { screen: 'main', tab: 'today', filter: 'tovet', day: 'today' };

// ---------- helpers ----------
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k === 'value') value = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid != null && kid !== false) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  if (value !== undefined) n.value = value;
  return n;
}
const btn = (label, onclick, cls = '') => el('button', { class: 'btn ' + cls, onclick, type: 'button' }, label);
const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const today = () => dayOf(Date.now());
const cur = () => S.clients.find((c) => c.id === S.activeId) || null;
const isApproved = (j) => j.status === 'approved' || j.status === 'applied';
const needsVet = (j) => (j.status === 'captured' || j.status === 'sent') && (j.screen?.verdict !== 'skip' || j.force);
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');

async function commit() { await save(S); render(); scheduleSync(); }

// ---------- connector sync (brain model <-> extension) ----------
const syncOn = () => !!(S.sync?.url && S.sync?.token);
let syncTimer, syncing = 0; // syncing = start time of the sync in flight, 0 when idle
function scheduleSync(ms = 4000) {
  if (!syncOn()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => doSync(false), ms);
}
async function doSync(manual) {
  if (!syncOn() || (syncing && Date.now() - syncing < 45000)) return;
  syncing = Date.now();
  try {
    const hadError = !!S.sync.lastError;
    const { count, notes } = await runSync(S, manual);
    const reload = S.sync.reloadWanted;
    S.sync.reloadWanted = false;
    await save(S);
    if (reload && inExtension && !S.clients.some(sweepRunning)) { chrome.runtime.reload(); return; }
    if (count) { render(); toast('From the brain: ' + (notes.join(', ') || 'updates applied')); scheduleSync(1500); pumpSweep(); }
    else if (manual || hadError || V.screen === 'clients') { render(); if (manual) toast('Synced'); }
  } catch (e) {
    S.sync.lastError = e.message;
    if (manual || V.screen === 'clients') render();
    if (manual) toast(e.message, true);
  } finally { syncing = 0; }
}

// ---------- automatic LinkedIn sweep ----------
let sweeping = false;
async function pumpSweep() {
  if (sweeping || !inExtension || !chrome.scripting) return;
  sweeping = true;
  try {
    for (;;) {
      const c = S.clients.find(sweepRunning);
      if (!c) break;
      await sweepStep(c, 15000, { save: () => save(S) });
      await save(S);
      if (!document.getElementById('modal').className && V.tab !== 'client') render();
      scheduleSync(1000);
    }
  } finally { sweeping = false; render(); }
}
function sweepNow(c) {
  if (!inExtension) return toast('The sweep only runs inside Chrome', true);
  if (!c.profile) return toast('Import a search profile first', true);
  if (!sweepRunning(c)) startSweep(c);
  commit(); pumpSweep();
}
function sweepCard(c) {
  const sw = c.sweep;
  const running = sweepRunning(c);
  const line = !sw ? 'Runs the last-24-hours title searches for this client on LinkedIn in a background tab, opens each role that fits, and queues it with its description. Takes a few minutes.'
    : running ? `Working: ${sw.searchesTotal - sw.queue.length} of ${sw.searchesTotal} result pages read, ${sw.pending.length} roles left to open, ${sw.added} added so far.`
    : `Last sweep: ${sw.seen} results read, ${sw.added} added to the queue, ${sw.skipped} skipped.${sw.note ? ' ' + sw.note : ''}`;
  return el('section', { class: 'card' },
    el('div', { class: 'row' }, el('h3', { text: 'Automatic LinkedIn sweep' }), el('span', { class: 'grow' }),
      btn(running ? 'Running…' : 'Sweep now', () => sweepNow(c), running ? '' : 'primary')),
    el('p', { class: sw?.status === 'error' ? 'warn' : 'muted', text: line }));
}

let toastTimer;
function toast(msg, bad) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, 3200);
}

async function copy(text, okMsg = 'Copied') {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = el('textarea', { value: text });
    document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  toast(okMsg);
}

function openUrl(url) {
  url = safeUrl(url);
  if (!url) return;
  if (inExtension) chrome.tabs.create({ url });
  else window.open(url, '_blank', 'noopener');
}

function openModal(title, ...body) {
  const m = document.getElementById('modal');
  m.replaceChildren(el('div', { class: 'sheet' },
    el('div', { class: 'sheet-head' }, el('h2', { text: title }), el('button', { class: 'x', onclick: closeModal, 'aria-label': 'Close', type: 'button' }, '×')),
    ...body));
  m.className = 'open';
}
function closeModal() { const m = document.getElementById('modal'); m.className = ''; m.replaceChildren(); }

function todayStats(c) {
  const d = today();
  const js = c.jobs.filter((j) => dayOf(j.capturedAt) === d);
  return {
    captured: js.length,
    approved: js.filter(isApproved).length,
    maybe: js.filter((j) => j.status === 'maybe').length,
    rejected: js.filter((j) => j.status === 'rejected').length,
    pending: c.jobs.filter(needsVet).length,
  };
}

// ---------- actions ----------
function addClient() {
  const name = el('input', { placeholder: 'Client name', class: 'in' });
  const go = () => {
    const c = newClient(name.value.trim() || 'New client');
    S.clients.push(c); S.activeId = c.id; V.screen = 'main'; V.tab = 'client';
    closeModal(); commit();
  };
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  openModal('New client', el('label', { class: 'field' }, 'Name', name), el('div', { class: 'row end' }, btn('Create client', go, 'primary')));
  name.focus();
}

function runSearch(c, s) {
  const d = today();
  c.runs[d] ||= {};
  c.runs[d][s.id] = (c.runs[d][s.id] || 0) + 1;
  c.activeSearchId = s.id; c.activeSearchDay = d;
  if (s.kind === 'copy') copy(s.text, s.url ? 'Prompt copied. Paste it into the search box.' : 'Copied');
  if (s.url) openUrl(s.url);
  commit();
}

function importReply(text) {
  const c = cur();
  if (!c) throw new Error('Create or pick a client first.');
  const parts = readReply(text);
  const done = applyParts(c, parts);
  if (!done.length) throw new Error('That JSON is not a profile, scoring model, vetting result or search list.');
  // The reply was meant to carry scoring rules, but they did not arrive whole.
  if (!parts.model && /"scoring_model"/.test(text)) done.push('the scoring rules were cut off, so the next vetting prompt asks for them again');
  if (parts.vet) { V.tab = 'jobs'; V.filter = 'approved'; }
  else if (parts.model) V.tab = 'client';
  return done.join(', ');
}

function pasteDialog(hint) {
  const ta = el('textarea', { class: 'in big', placeholder: 'Paste the full reply from the GPT or brain here' });
  const go = async () => {
    try { const msg = importReply(ta.value); closeModal(); await commit(); toast('Imported: ' + msg); }
    catch (e) { toast(e.message, true); }
  };
  const fromClip = async () => {
    try { ta.value = await navigator.clipboard.readText(); } catch { toast('Clipboard blocked, paste with Ctrl+V', true); }
  };
  openModal('Paste a reply',
    el('p', { class: 'muted', text: hint || 'Works for any reply this extension asked for: the search profile, the scoring model, vetting verdicts, or brain commands. It detects which one it is.' }),
    ta,
    el('div', { class: 'row end' }, btn('Paste from clipboard', fromClip), btn('Import', go, 'primary')));
  ta.focus();
}

async function captureFromTab() {
  const c = cur();
  if (!c) return toast('Create a client first', true);
  let data = { url: '', title: '', company: '', location: '', postedText: '', applicants: '', description: '', remote: false };
  let note = '';
  if (inExtension) {
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      data.url = tab?.url || '';
      const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractJob });
      if (res?.result) data = { ...data, ...res.result };
    } catch {
      note = 'Could not read this page. Fill in the fields by hand.';
    }
  } else note = 'Preview mode: page capture only works inside the installed extension.';
  jobDialog(c, data, note);
}

function jobDialog(c, data, note) {
  const f = {
    title: el('input', { class: 'in', value: data.title }),
    company: el('input', { class: 'in', value: data.company }),
    location: el('input', { class: 'in', value: data.location }),
    postedText: el('input', { class: 'in', value: data.postedText, placeholder: 'e.g. 3 hours ago' }),
    url: el('input', { class: 'in', value: data.url }),
    description: el('textarea', { class: 'in mid', value: data.description, placeholder: 'Job description (select text on the page before capturing to use just that)' }),
  };
  const box = el('div', { class: 'screen' });
  const read = () => {
    const j = { ...data };
    for (const k of Object.keys(f)) j[k] = f[k].value.trim();
    j.url = canonicalUrl(j.url);
    j.postedHours = parsePosted(j.postedText);
    j.remote = data.remote || /\bremote\b/i.test(j.location);
    return j;
  };
  const refresh = () => {
    const j = read();
    const dup = findDuplicate(j, c.jobs);
    const sc = screenJob(j, c);
    box.replaceChildren(...[
      dup ? el('div', { class: 'warn', text: `Already captured for this client (${dup.jid}, ${dup.status}).` }) : null,
      screenBadge(sc), reasonList(sc.reasons)].filter(Boolean));
  };
  Object.values(f).forEach((i) => i.addEventListener('input', refresh));
  const saveJob = () => {
    const j = read();
    if (!j.title) return toast('A title is required', true);
    c.jobs.push({
      id: 'j' + Date.now().toString(36), jid: 'J' + c.seq++,
      url: j.url, title: j.title, company: j.company, location: j.location, postedText: j.postedText,
      postedHours: j.postedHours, applicants: j.applicants || '', description: j.description, remote: j.remote,
      searchId: c.activeSearchDay === today() ? c.activeSearchId : null,
      capturedAt: Date.now(), screen: screenJob(j, c), status: 'captured',
    });
    closeModal(); commit(); toast('Captured ' + j.title);
  };
  openModal('Capture job',
    note ? el('div', { class: 'warn', text: note }) : null,
    el('label', { class: 'field' }, 'Title', f.title),
    el('div', { class: 'two' }, el('label', { class: 'field' }, 'Company', f.company), el('label', { class: 'field' }, 'Location', f.location)),
    el('div', { class: 'two' }, el('label', { class: 'field' }, 'Posted', f.postedText), el('label', { class: 'field' }, 'URL', f.url)),
    el('label', { class: 'field' }, 'Description', f.description),
    box,
    el('div', { class: 'row end' }, btn('Cancel', closeModal), btn('Save to queue', saveJob, 'primary')));
  refresh();
}

// Most promising first: the jobs the GPT is most likely to approve reach it soonest. A job
// whose description could not be read goes last, because the GPT cannot judge it (a slot spent
// on one came back "the job description is missing").
const readable = (j) => (badDescription(j.description) ? 0 : 1);
// A job the GPT would refuse outright (a hard blocker) keeps the number its rules give it, so
// it is ordered by its verdict first: jobs worth a vetting slot always come before it.
const worth = (j) => (j.screen?.verdict === 'skip' && !j.force ? 0 : 1);
const byScore = (a, b) => worth(b) - worth(a) || readable(b) - readable(a) || (b.screen?.score ?? 0) - (a.screen?.score ?? 0) || b.capturedAt - a.capturedAt;

// The jobs the next vetting prompt carries. Jobs without a description never ride along with
// jobs that have one: they wait (the next sweep tries to read them again) and are only sent
// once nothing else is left.
function nextBatch(c) {
  const fresh = c.jobs.filter((j) => j.status === 'captured' && needsVet(j));
  const pool = (fresh.length ? fresh : c.jobs.filter((j) => j.status === 'sent')).sort(byScore);
  const ready = pool.filter(readable);
  return (ready.length ? ready : pool).slice(0, BATCH);
}

function copyVetBatch(c) {
  ageWaiting(c); // pick the batch on the ages the jobs have now
  const batch = nextBatch(c);
  if (!batch.length) return toast('Nothing waiting for vetting', true);
  // The same prompt also asks the GPT how it scores (or to correct its rules) when that is due.
  const ask = modelAsk(c);
  const also = ask === 'first' ? ' It also asks the GPT how it scores, so copy its whole reply back.'
    : ask === 'correct' ? ' It also asks the GPT to correct its scoring rules, so copy its whole reply back.' : '';
  copy(vetPrompt(c, batch, ask), `Vetting prompt for ${batch.length} job${batch.length === 1 ? '' : 's'} copied. Paste it into the client's GPT.${also}`);
  if (ask === 'correct') c.correctionAsks = (c.correctionAsks || 0) + 1;
  batch.forEach((j) => { j.status = 'sent'; });
  commit();
}

function copyApprovedTsv(c, jobs) {
  const rows = jobs.filter(isApproved);
  if (!rows.length) return toast('No approved roles in this view', true);
  const cell = (s) => String(s ?? '').replace(/[\t\n\r]+/g, ' ');
  const lines = [['Date', 'Company', 'Title', 'Location', 'Posted', 'URL', 'Fit', 'Interview odds', 'Why', 'Résumé angle'].join('\t'),
    ...rows.map((j) => [dayOf(j.capturedAt), j.company, j.title, j.location, j.postedText, j.url, j.vet?.score ?? '', j.vet?.odds ?? '', j.vet?.reason ?? '', j.vet?.angle ?? ''].map(cell).join('\t'))];
  copy(lines.join('\n'), `${rows.length} approved role${rows.length === 1 ? '' : 's'} copied as a table. Paste into your tracker.`);
}

// ---------- small view pieces ----------
function screenBadge(sc) {
  // With a scoring model the number is the score this client's GPT is expected to give.
  if (sc.gpt) {
    const said = { apply: 'likely apply', maybe: 'likely maybe', skip: 'likely skip' }[sc.gpt.verdict];
    const cls = { apply: 'vet', maybe: 'borderline', skip: 'skip' }[sc.gpt.verdict];
    if (sc.gpt.blocked) {
      return el('span', { class: 'badge skip', title: 'A hard blocker in this client\'s GPT scoring model' }, `GPT would skip it: blocker · its rules give ~${sc.score}`);
    }
    if (sc.gpt.asIs != null) {
      return el('span', { class: 'badge borderline', title: 'Predicted from this client\'s GPT scoring model' }, `Needs its description · could score ~${sc.score}`);
    }
    return el('span', { class: 'badge ' + cls, title: 'Predicted from this client\'s GPT scoring model' }, `GPT would give ~${sc.score} · ${said}`);
  }
  const label = { vet: 'Worth vetting', borderline: 'Borderline', skip: 'Likely skip', unknown: 'Not screened' }[sc.verdict];
  return el('span', { class: 'badge ' + sc.verdict }, `${label} · ${sc.score}`);
}
function reasonList(reasons) {
  return el('ul', { class: 'reasons' }, reasons.map((r) => el('li', { class: r.sign === '+' ? 'pos' : r.sign === '-' ? 'neg' : r.sign === '~' ? 'mid' : 'unk' }, r.text)));
}
function chips(items, cls = '') {
  return items?.length ? el('div', { class: 'chips' }, items.map((t) => el('span', { class: 'chip ' + cls, text: t }))) : el('span', { class: 'muted', text: 'none' });
}
function progress(done, target) {
  const pct = Math.min(100, Math.round((done / Math.max(1, target)) * 100));
  return el('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': done, 'aria-valuemax': target }, el('div', { class: 'fill' + (done >= target ? ' full' : ''), style: `width:${pct}%` }));
}

// ---------- coach: the single next best move ----------
function coach(c, pb, stats, t) {
  if (!c.profile) {
    return { title: 'Start with the intake', body: 'Copy the intake prompt into this client\'s GPT project, then paste the reply back here. That builds the whole search.',
      actions: [['Copy intake prompt', () => { copy(intakePrompt(c), 'Intake prompt copied. Send it in the client\'s GPT.'); }, 'primary'], ['Paste GPT reply', () => pasteDialog()]] };
  }
  // With jobs already waiting, the vetting prompt itself asks the GPT how it scores, so there
  // is no separate step to remember. The scoring questions on their own are for a client with
  // nothing to vet yet: the first sweep is then ranked the GPT's way from the start.
  if (!c.model && !c.modelLater && !t.pending) {
    return { title: 'Teach it how this GPT scores', body: 'One more prompt for the client\'s GPT. Its answer lets every job show the score that GPT would most likely give, so only the strong ones are sent for vetting.',
      actions: [['Copy scoring questions', () => copy(scoringPrompt(c), 'Scoring questions copied. Send them in the client\'s GPT.'), 'primary'], ['Paste GPT reply', () => pasteDialog()],
        ['Later', () => { c.modelLater = true; commit(); }]] };
  }
  const learns = { first: ' This prompt also asks the GPT how it scores. From then on every job shows the score that GPT would most likely give.',
    correct: ' This prompt also asks the GPT to correct its scoring rules, because the predictions have drifted from its real scores.' }[modelAsk(c)] || '';
  if (t.pending >= BATCH || (t.pending > 0 && t.approved + t.pending >= c.dailyTarget) || (t.pending > 0 && !c.model)) {
    return { title: `Vet the ${t.pending} waiting job${t.pending === 1 ? '' : 's'}`, body: 'Clear the queue before sourcing more. The verdicts tell you which searches are paying off.' + learns,
      actions: [['Copy vetting prompt', () => copyVetBatch(c), 'primary'], ['Paste GPT reply', () => pasteDialog()]] };
  }
  if (t.approved >= c.dailyTarget) {
    return { title: 'Target hit for today', body: 'Run the debrief so tomorrow\'s searches learn from today\'s approvals and rejections.',
      actions: [['Copy debrief prompt', () => copy(refinePrompt(c, pb, stats), 'Debrief prompt copied'), 'primary'], ['Copy approved table', () => copyApprovedTsv(c, c.jobs.filter((j) => dayOf(j.capturedAt) === today()))]] };
  }
  const next = pb.find((s) => !stats[s.id]?.runsToday && !/^Re-sweep/.test(s.label));
  if (next) {
    const g = GROUPS.find((x) => x.key === next.group);
    return { title: `Next search: ${next.label}`, body: `${g.title}. Capture every role that looks right, then come back for the next one. ${c.dailyTarget - t.approved} more approved roles to go.`,
      actions: [[next.kind === 'copy' ? 'Copy and open' : 'Open search', () => runSearch(c, next), 'primary'], ['Capture this tab', captureFromTab]] };
  }
  if (t.pending > 0) {
    return { title: `Vet the ${t.pending} waiting job${t.pending === 1 ? '' : 's'}`, body: 'Every search has been run once today.',
      actions: [['Copy vetting prompt', () => copyVetBatch(c), 'primary'], ['Paste GPT reply', () => pasteDialog()]] };
  }
  const resweep = pb.find((s) => /^Re-sweep/.test(s.label));
  return { title: 'All searches run, still short', body: 'Re-sweep for posts from the last few hours, or ask the brain for new angles based on what has been approved so far.',
    actions: [resweep ? ['Re-sweep last 4h', () => runSearch(c, resweep), 'primary'] : null, ['Copy brain brief', () => copy(brainBrief(c, pb, stats, t), 'Brain brief copied')]].filter(Boolean) };
}

// ---------- how this client's GPT scores ----------
function accuracy(c) {
  const cal = c.calib;
  if (!cal?.n) return { text: 'Not checked against real GPT scores yet. That happens by itself each time you paste verdicts from this client\'s GPT.', drifting: false };
  if (cal.n < 3) return { text: `Checked against ${cal.n} real GPT score${cal.n === 1 ? '' : 's'} so far. It starts correcting itself at 3.`, drifting: false };
  const before = cal.maeRaw > cal.mae + 1 ? ` (${cal.maeRaw} before it corrected itself)` : '';
  // The harder test: the score shown before a job was sent, against what the GPT then gave.
  const rec = cal.forecast?.recent;
  const lean = rec?.n && Math.abs(rec.bias) >= 5 ? `, ${rec.bias > 0 ? 'too high' : 'too low'} by ${Math.abs(rec.bias)} overall` : '';
  const shown = rec?.n ? ` The harder test: for the last ${rec.n} role${rec.n === 1 ? '' : 's'} sent, the score shown beforehand was off by ${rec.mae} points on average${lean}.`
      + (cal.forecast.n < rec.n ? ` The GPT has rewritten its rules since ${cal.forecast.n ? 'some' : 'all'} of them, so the next verdicts show how the new rules do.` : '')
    : ' These are the roles the rules were written from; the next verdicts show how well they predict new roles.';
  return { text: `Checked against ${cal.n} real GPT scores: predictions are off by ${cal.mae} points on average${before}${cal.agree != null ? `, and the apply-or-not call matches ${cal.agree}% of the time` : ''}.` + shown,
    drifting: drifting(c) };
}

function scoringCard(c) {
  const m = c.model;
  const copyQ = () => copy(scoringPrompt(c), 'Scoring questions copied. Send them in the client\'s GPT project.');
  if (!m) {
    return el('section', { class: 'card' },
      el('h3', { text: 'Teach it how this client\'s GPT scores' }),
      el('p', { class: 'muted', text: 'Until this is done, jobs are ranked by a general checklist, which is why the numbers do not match the GPT. You do not have to do anything extra: the next vetting prompt asks the GPT how it scores, and its reply teaches the tool. To do it before any job is vetted, use the two buttons below. From then on every job shows the score that GPT would most likely give, before you send it.' }),
      el('ol', { class: 'steps' },
        el('li', {}, 'Copy the scoring questions and send them in this client\'s GPT project.'),
        el('li', {}, 'Copy the GPT\'s whole reply and paste it back here.')),
      el('div', { class: 'row wrap' }, btn('1. Copy scoring questions', copyQ, 'primary'), btn('2. Paste GPT reply', () => pasteDialog(), 'primary')));
  }
  const acc = accuracy(c);
  const top = Math.max(...m.factors.map((f) => f.weight));
  const how = (r) => [r.match.length ? r.match.slice(0, 6).join(', ') + (r.match.length > 6 ? '…' : '') : '',
    r.tests.map((t) => t.name.replace(/_/g, ' ') + (t.arg != null ? ' ' + t.arg : '')).join(' and ')].filter(Boolean).join(' / ');
  const named = (r) => (r.label ? `${r.label}${how(r) && how(r).toLowerCase() !== r.label.toLowerCase() ? ' (' + how(r) + ')' : ''}` : how(r));
  const looksAt = (f) => (f.type === 'count' || f.levels.some((l) => l.match.length) ? ` · looks at ${f.field === 'any' ? 'the whole posting' : 'the ' + f.field}` : '');
  const levels = (f) => (f.type === 'count'
    ? [el('li', { text: `Full points when ${f.fullAt}% of these are named: ${f.phrases.slice(0, 14).join(', ')}${f.phrases.length > 14 ? '…' : ''}` }),
      el('li', { class: 'muted', text: `${f.def}% when the description is missing` })]
    : [...f.levels.map((l) => el('li', { text: `${l.percent}% · ${named(l)}` })), el('li', { class: 'muted', text: `${f.def}% when nothing matches` })]);
  const remove = () => {
    if (!confirm(`Remove the scoring model for ${c.name}? Jobs go back to the general checklist.`)) return;
    delete c.model; delete c.calib; delete c.modelAt; rescore(c); commit();
  };
  return el('section', { class: 'card' },
    el('div', { class: 'row' }, el('h3', { class: 'grow', text: 'How this client\'s GPT scores' }),
      el('span', { class: 'muted small', text: `apply from ${m.thresholds.apply} · maybe from ${m.thresholds.maybe}` })),
    overfit(c) ? el('p', { class: 'muted small', text: `${c.modelUse.rare.length} of these rules have matched one posting or none out of the ${c.modelUse.postings} read so far: they describe the few roles the GPT had in front of it.`
      + (modelAsk(c) === 'correct' ? ' The next vetting prompt asks the GPT to rewrite them in general terms.' : '') }) : null,
    c.calib?.cut ? el('p', { class: 'muted small', text: `In its real verdicts so far this GPT has said maybe only from about ${c.calib.cut.maybe} and ${c.calib.cut.apply > 100 ? 'has not approved a single role' : 'apply from about ' + c.calib.cut.apply}. The "likely" label on each job follows that.` }) : null,
    el('p', { class: acc.drifting ? 'warn' : 'muted small', text: acc.text + (acc.drifting ? ' The rules have drifted from how the GPT really scores. ' + (modelAsk(c) === 'correct' ? 'The next vetting prompt asks the GPT to correct them.' : 'After a few more real scores the vetting prompt asks the GPT to correct them.') + ' You can also send the correction prompt on its own.' : '') }),
    m.factors.map((f) => el('div', { class: 'factor' },
      el('div', { class: 'row' }, el('span', { class: 'grow', text: f.name }), el('span', { class: 'count small', text: `${Math.round(f.weight)} pts` })),
      el('div', { class: 'bar thin' }, el('div', { class: 'fill', style: `width:${Math.round((f.weight / top) * 100)}%` })))),
    el('details', {}, el('summary', { text: 'Show the rules' }),
      m.factors.map((f) => el('div', { class: 'rules' }, el('b', { text: `${f.name} · ${Math.round(f.weight)} pts${looksAt(f)}` }), el('ul', { class: 'plain small' }, levels(f)))),
      m.blockers.length || m.manual?.length ? el('div', { class: 'rules' }, el('b', { text: 'Hard blockers' }), el('ul', { class: 'plain small' },
        m.blockers.map((b) => el('li', { text: named(b) })), (m.manual || []).map((b) => el('li', { class: 'muted', text: `${b} (cannot be checked automatically)` })))) : null,
      m.caps.length ? el('div', { class: 'rules' }, el('b', { text: 'Caps' }), el('ul', { class: 'plain small' }, m.caps.map((x) => el('li', { text: `never above ${x.max}: ${named(x)}` })))) : null,
      m.adjustments.length ? el('div', { class: 'rules' }, el('b', { text: 'Adjustments' }), el('ul', { class: 'plain small' }, m.adjustments.map((x) => el('li', { text: `${x.points > 0 ? '+' : ''}${x.points}: ${named(x)}` })))) : null,
      m.notes ? el('p', { class: 'muted small', text: m.notes }) : null),
    m.warnings?.length ? el('details', { class: 'warn' }, el('summary', { text: `${m.warnings.length} rule${m.warnings.length === 1 ? '' : 's'} in the GPT's answer could not be used` }),
      el('ul', { class: 'plain small' }, m.warnings.map((w) => el('li', { text: w })))) : null,
    el('div', { class: 'row wrap' },
      c.calib?.n >= 3 ? btn('Copy correction prompt', () => copy(correctionPrompt(c), 'Correction prompt copied. Send it in the client\'s GPT, then paste its reply.'), acc.drifting ? 'primary' : '') : null,
      btn('Paste GPT reply', () => pasteDialog()),
      btn('Ask again from scratch', copyQ, 'ghost'),
      btn('Remove', remove, 'ghost danger')));
}

// ---------- sharing one client's setup with a teammate ----------
function download(name, data) {
  const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' })), download: name });
  a.click(); URL.revokeObjectURL(a.href);
}
function shareClient(c) {
  // The search profile and the scoring rules, without captured jobs or the connector token.
  const setup = { name: c.name, gptUrl: c.gptUrl, dailyTarget: c.dailyTarget, profile: c.profile, profileUpdatedAt: c.profileUpdatedAt,
    customSearches: c.customSearches, model: c.model ? exportModel(c.model) : null, calib: c.calib || null };
  download(`sourcing-desk-${c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'client'}.json`, { sourcingDeskClient: 1, client: setup });
  toast('Setup file saved. Send it to your teammate, who adds it with Import client.');
}
function importClient(data) {
  if (Array.isArray(data?.clients)) throw new Error('That is a full backup. Use Restore backup for it.');
  const src = data?.sourcingDeskClient ? data.client : null;
  if (!src || typeof src !== 'object') throw new Error('Not a Sourcing Desk client file');
  const c = newClient(String(src.name || 'Imported client').slice(0, 80));
  c.gptUrl = safeUrl(src.gptUrl);
  c.dailyTarget = Math.max(1, Number(src.dailyTarget) || 10);
  applyParts(c, { profile: src.profile || null, searches: Array.isArray(src.customSearches) ? src.customSearches : null, model: src.model || null });
  if (src.profile) c.profileUpdatedAt = Number(src.profileUpdatedAt) || Date.now();
  // The sender's correction is kept until this browser has verdicts of its own to learn from.
  const k = src.calib;
  if (c.model && k && Number.isFinite(k.a) && Number.isFinite(k.b)) {
    c.calib = { n: Number(k.n) || 0, a: k.a, b: k.b, mae: Number(k.mae) || null, maeRaw: Number(k.maeRaw) || null, agree: Number(k.agree) || null, drift: [], shared: true, at: Date.now() };
  }
  S.clients.push(c); S.activeId = c.id; V.screen = 'main'; V.tab = 'client';
  return c;
}

function howItWorks() {
  const step = (title, text) => el('li', {}, el('b', { text: title + ' ' }), text);
  openModal('How Sourcing Desk works',
    el('p', { class: 'muted', text: 'Each client has a GPT project that knows their résumé. This panel finds roles for the client, ranks them the way that GPT would, and sends only the strongest for a verdict.' }),
    el('h3', { text: 'Once per client' }),
    el('ol', { class: 'steps' },
      step('Add the client.', 'All clients → Add client. Paste the link to their GPT project on the Client tab.'),
      step('Build the search.', 'Client tab → Copy intake prompt, send it in the GPT project, paste the whole reply back with Paste GPT reply.'),
      step('Teach it the GPT\'s scoring.', 'Nothing to do: the first vetting prompt also asks the GPT how it scores, and its reply teaches the tool. Jobs then show the score that GPT would most likely give. (To do it before the first sweep: Client tab → Copy scoring questions.)')),
    el('h3', { text: 'Every day' }),
    el('ol', { class: 'steps' },
      step('Sweep.', 'Today tab → Sweep now. Be signed in to LinkedIn in this Chrome. It reads the last 24 hours and queues the best roles with their descriptions. It takes a few minutes.'),
      step('Vet.', 'Jobs tab → Copy vetting prompt, send it in the GPT project, copy the GPT\'s whole reply, then Paste GPT reply. The strongest jobs go first. Repeat until the daily target is reached.'),
      step('Hand over.', 'Jobs tab → Copy approved as table, and paste into your tracker.')),
    el('p', { class: 'muted small', text: 'Everything is stored in this browser only. To give a teammate a client that is already set up, use Share setup on the Client tab; they add it with Import client.' }),
    el('div', { class: 'row end' }, btn('Got it', closeModal, 'primary')));
}

// ---------- screens ----------
function renderHeader(c) {
  const sel = el('select', { class: 'in client-select', 'aria-label': 'Client', onchange: (e) => { S.activeId = e.target.value; commit(); }, value: S.activeId },
    S.clients.map((x) => el('option', { value: x.id, text: x.name })));
  return el('header', {},
    el('div', { class: 'row' }, el('strong', { class: 'brand', text: 'Sourcing Desk' }), el('span', { class: 'grow' }), btn('All clients', () => { V.screen = 'clients'; render(); }, 'ghost')),
    c ? el('div', { class: 'row' }, sel, btn('Paste reply', () => pasteDialog(), 'ghost')) : null,
    c ? el('nav', { class: 'tabs' }, [['today', 'Today'], ['searches', 'Searches'], ['jobs', 'Jobs'], ['client', 'Client']].map(([k, label]) =>
      el('button', { class: 'tab' + (V.tab === k ? ' on' : ''), type: 'button', onclick: () => { V.tab = k; render(); } }, label))) : null);
}

function renderClients() {
  const cards = S.clients.map((c) => {
    const t = todayStats(c);
    return el('button', { class: 'card client-card', type: 'button', onclick: () => { S.activeId = c.id; V.screen = 'main'; V.tab = 'today'; commit(); } },
      el('div', { class: 'row' }, el('strong', { text: c.name }), el('span', { class: 'grow' }), el('span', { class: 'count', text: `${t.approved}/${c.dailyTarget}` })),
      progress(t.approved, c.dailyTarget),
      el('div', { class: 'muted', text: c.profile ? `${t.captured} captured today · ${t.pending} waiting for vetting` : 'No search profile yet' }));
  });
  const file = el('input', { type: 'file', accept: 'application/json', hidden: true, onchange: async (e) => {
    try {
      const data = JSON.parse(await e.target.files[0].text());
      if (!Array.isArray(data.clients)) throw new Error('Not a Sourcing Desk backup file');
      if (!confirm(`Replace everything with this backup (${data.clients.length} clients)?`)) return;
      S = { ...data, sync: S.sync }; commit(); toast('Backup restored');
    } catch (err) { toast(err.message, true); }
  } });
  // The connector token never leaves this browser through a backup file.
  const exportAll = () => download(`sourcing-desk-${today()}.json`, { ...S, sync: undefined });
  const oneFile = el('input', { type: 'file', accept: 'application/json', hidden: true, onchange: async (e) => {
    try { const c = importClient(JSON.parse(await e.target.files[0].text())); await commit(); toast(`${c.name} added`); }
    catch (err) { toast(err.message, true); }
  } });
  return el('main', {},
    el('div', { class: 'row' }, el('h1', { text: 'Clients' }), el('span', { class: 'grow' }), btn('How it works', howItWorks, 'ghost'), btn('Add client', addClient, 'primary')),
    cards.length ? cards : el('div', { class: 'empty' },
      el('p', { text: 'No clients yet. Add your first client, or import a setup file a teammate sent you.' }),
      el('div', { class: 'row wrap', style: 'justify-content:center' }, btn('How it works', howItWorks), btn('Import client', () => oneFile.click()))),
    renderConnector(),
    el('div', { class: 'row wrap foot' }, btn('Import client', () => oneFile.click(), 'ghost'), btn('Export backup', exportAll, 'ghost'), btn('Restore backup', () => file.click(), 'ghost'), file, oneFile));
}

function renderConnector() {
  const sy = S.sync;
  const set = (key) => (e) => { sy[key] = key === 'url' ? baseUrl(e.target.value) : e.target.value.trim(); sy.lastError = ''; commit(); };
  const token = el('input', { class: 'in', type: 'password', value: sy.token, placeholder: 'Shared secret', autocomplete: 'off', onchange: set('token') });
  const status = !syncOn() ? 'Not connected. Deploy the connector server, then enter its address and token.'
    : sy.lastError ? 'Problem: ' + sy.lastError
    : sy.lastSync ? 'Connected. Last synced ' + new Date(sy.lastSync).toLocaleTimeString() : 'Not synced yet.';
  return el('section', { class: 'card' },
    el('h3', { text: 'Brain connector (Muse)' }),
    el('p', { class: 'muted', text: 'Lets your brain model read every client\'s search and direct it. Client data is sent to your connector server, and from there to the model you connect.' }),
    el('label', { class: 'field' }, 'Connector server address',
      el('input', { class: 'in', value: sy.url, placeholder: 'https://sourcing-desk.your-name.workers.dev', onchange: set('url') })),
    el('label', { class: 'field' }, 'Token', token),
    el('div', { class: 'row wrap' },
      btn('Generate token', () => { sy.token = newToken(); commit(); toast('New token set. Copy it into the server and into Muse.'); }),
      sy.token ? btn('Copy token', () => copy(sy.token, 'Token copied')) : null,
      syncOn() ? btn('Sync now', () => doSync(true), 'primary') : null),
    el('p', { class: (sy.lastError ? 'warn' : 'muted small'), text: status }),
    sy.url ? el('div', { class: 'row wrap' }, btn('Copy setup message for Muse', () => copy(museSetupMessage(sy.url), 'Setup message copied. Send it to Muse.'))) : null);
}

function renderToday(c, pb, stats, t) {
  const k = coach(c, pb, stats, t);
  const unrun = pb.filter((s) => !stats[s.id]?.runsToday).length;
  return el('main', {},
    el('section', { class: 'card' },
      el('div', { class: 'row' }, el('span', { class: 'big-num', text: `${t.approved}` }), el('span', { class: 'muted', text: `of ${c.dailyTarget} approved today` })),
      progress(t.approved, c.dailyTarget),
      el('div', { class: 'stats' },
        el('div', {}, el('b', { text: t.captured }), ' captured'), el('div', {}, el('b', { text: t.pending }), ' to vet'),
        el('div', {}, el('b', { text: t.maybe }), ' maybe'), el('div', {}, el('b', { text: t.rejected }), ' rejected'))),
    c.directive ? el('section', { class: 'card directive' },
      el('div', { class: 'row' }, el('div', { class: 'eyebrow', text: 'From the brain' }), el('span', { class: 'grow' }),
        el('span', { class: 'muted small', text: new Date(c.directive.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }),
        btn('Done', () => { c.directive = null; commit(); }, 'ghost')),
      el('p', { class: 'pre', text: c.directive.text })) : null,
    c.profile ? sweepCard(c) : null,
    el('section', { class: 'card coach' },
      el('div', { class: 'eyebrow', text: 'Next move' }),
      el('h2', { text: k.title }), el('p', { text: k.body }),
      el('div', { class: 'row wrap' }, k.actions.map(([label, fn, cls]) => btn(label, fn, cls || '')))),
    el('section', { class: 'card' },
      el('div', { class: 'row' }, el('h3', { text: 'On a job page?' }), el('span', { class: 'grow' }), el('kbd', { text: 'Alt+Shift+C' })),
      el('p', { class: 'muted', text: 'Capture reads the title, company, location, posting age and description, then pre-screens it against the profile.' }),
      el('div', { class: 'row wrap' }, btn('Capture this tab', captureFromTab, 'primary'), btn('Add by hand', () => jobDialog(c, { url: '', title: '', company: '', location: '', postedText: '', description: '' }, '')))),
    c.profile ? el('p', { class: 'muted center', text: `${pb.length - unrun} of ${pb.length} searches run today` }) : null);
}

function renderSearches(c, pb, stats) {
  if (!pb.length) return el('main', {}, el('div', { class: 'empty', text: 'Searches appear here once the client has a search profile. Go to the Client tab and run the intake.' }));
  return el('main', {}, GROUPS.map((g) => {
    const rows = pb.filter((s) => s.group === g.key);
    if (!rows.length) return null;
    return el('section', { class: 'card' },
      el('h3', { text: g.title }), el('p', { class: 'muted', text: g.hint }),
      rows.map((s) => {
        const st = stats[s.id] || { runsToday: 0, captured: 0, approved: 0 };
        return el('div', { class: 'search' + (st.runsToday ? ' done' : '') },
          el('div', { class: 'grow' },
            el('div', { class: 'search-label' }, st.runsToday ? el('span', { class: 'tick', title: 'Run today' }, '✓ ') : null, s.label),
            s.why ? el('div', { class: 'muted small clamp', text: s.why, title: s.why }) : null,
            st.captured ? el('div', { class: 'small yield', text: `${st.captured} captured · ${st.approved} approved` }) : null),
          btn(s.kind === 'copy' ? (s.url ? 'Copy + open' : 'Copy') : 'Open', () => runSearch(c, s), st.runsToday ? '' : 'primary'),
          g.key === 'custom' ? btn('×', () => { c.customSearches = c.customSearches.filter((x) => x.text !== (s.kind === 'link' ? s.url : s.text)); commit(); }, 'ghost') : null);
      }));
  }));
}

function jobCard(c, j) {
  const set = (status) => () => { j.status = status; commit(); };
  const href = safeUrl(j.url);
  // LinkedIn's label is from when the job was found; a job that has been waiting says how old it is now.
  const waited = j.capturedAt ? (Date.now() - j.capturedAt) / 3.6e6 : 0;
  const waiting = j.status === 'captured' || j.status === 'sent';
  const ageNow = waiting && waited >= 3 && j.postedHours != null ? `now ${j.postedHours < 36 ? j.postedHours + ' hours' : Math.round(j.postedHours / 24) + ' days'} old` : '';
  const meta = [j.company, j.location, j.postedText && waited >= 3 ? j.postedText + ' when found' : j.postedText, j.ageShort || ageNow, j.applicants].filter(Boolean).join(' · ');
  const statusLabel = { captured: 'To vet', sent: 'Sent to GPT', approved: 'Approved', maybe: 'Maybe', rejected: 'Rejected', applied: 'Applied' }[j.status];
  return el('article', { class: 'card job ' + j.status },
    el('div', { class: 'row top' },
      el('div', { class: 'grow' },
        href ? el('a', { class: 'job-title', href, target: '_blank', rel: 'noopener', text: j.title }) : el('span', { class: 'job-title', text: j.title }),
        el('div', { class: 'muted small', text: meta }),
        j.details ? el('div', { class: 'muted small', text: j.details }) : null,
        badDescription(j.description) && !j.vet ? el('div', { class: 'small nodesc', text: 'No description yet, so it is sent to the GPT last. The next sweep tries to read it again.' }) : null),
      el('span', { class: 'status ' + j.status, text: statusLabel })),
    j.vet
      ? el('div', { class: 'vet' },
          el('div', { class: 'small' }, j.vet.score != null ? el('b', { text: `Fit ${j.vet.score}` }) : null, j.vet.odds ? ` · interview odds ${j.vet.odds}` : '',
            j.vet.predicted != null ? el('span', { class: 'muted', text: ` · predicted ${j.vet.predicted}` }) : null),
          j.vet.reason ? el('p', { text: j.vet.reason }) : null,
          j.vet.angle ? el('p', { class: 'small' }, el('b', { text: 'Lead with: ' }), j.vet.angle) : null,
          j.vet.risks ? el('p', { class: 'small' }, el('b', { text: 'Risks: ' }), j.vet.risks) : null)
      : el('details', {}, el('summary', {}, screenBadge(j.screen)), reasonList(j.screen.reasons)),
    el('div', { class: 'row wrap actions' },
      el('span', { class: 'muted small', text: j.jid }), el('span', { class: 'grow' }),
      !j.vet && j.screen.verdict === 'skip' && !j.force && j.status === 'captured' ? btn('Vet anyway', () => { j.force = true; commit(); }, 'ghost') : null,
      j.status === 'approved' ? btn('Mark applied', set('applied'), 'ghost') : null,
      !isApproved(j) ? btn('Approve', set('approved'), 'ghost') : null,
      j.status !== 'rejected' ? btn('Reject', set('rejected'), 'ghost') : null,
      btn('Delete', () => { c.jobs = c.jobs.filter((x) => x.id !== j.id); commit(); }, 'ghost danger')));
}

function renderJobs(c, t) {
  const d = today();
  const inDay = c.jobs.filter((j) => V.day === 'all' || dayOf(j.capturedAt) === d);
  const filters = {
    tovet: ['To vet', (j) => j.status === 'captured' || j.status === 'sent'],
    approved: ['Approved', isApproved],
    maybe: ['Maybe', (j) => j.status === 'maybe'],
    rejected: ['Rejected', (j) => j.status === 'rejected'],
    all: ['All', () => true],
  };
  // The backlog of unvetted jobs always shows, whatever day it was captured.
  const pool = V.filter === 'tovet' ? c.jobs : inDay;
  // Waiting jobs are listed strongest first; everything else newest first.
  const list = pool.filter(filters[V.filter][1]).sort(V.filter === 'tovet' ? byScore : (a, b) => b.capturedAt - a.capturedAt);
  return el('main', {},
    el('section', { class: 'card' },
      el('div', { class: 'row wrap' },
        btn(`Copy vetting prompt (${nextBatch(c).length})`, () => copyVetBatch(c), t.pending ? 'primary' : ''),
        btn('Paste GPT reply', () => pasteDialog('Paste the GPT\'s whole reply. Each verdict is matched to its job by id, and scoring rules in the reply are saved too.'))),
      el('p', { class: 'muted small', text: `Sends up to ${BATCH} of the strongest waiting jobs per prompt so the GPT reads each description properly. ${t.pending} waiting.`
        + ({ first: ' The next prompt also asks the GPT how it scores, so the jobs here can be ranked its way.', correct: ' The next prompt also asks the GPT to correct its scoring rules.' }[modelAsk(c)] || '') })),
    el('div', { class: 'row wrap filters' },
      Object.entries(filters).map(([k, [label, fn]]) => el('button', { class: 'pill' + (V.filter === k ? ' on' : ''), type: 'button', onclick: () => { V.filter = k; render(); } },
        `${label} ${(k === 'tovet' ? c.jobs : inDay).filter(fn).length}`)),
      el('span', { class: 'grow' }),
      el('select', { class: 'in mini', 'aria-label': 'Period', value: V.day, onchange: (e) => { V.day = e.target.value; render(); } },
        el('option', { value: 'today', text: 'Today' }), el('option', { value: 'all', text: 'All time' }))),
    list.length ? list.map((j) => jobCard(c, j)) : el('div', { class: 'empty', text: 'Nothing here yet.' }),
    inDay.some(isApproved) ? el('div', { class: 'row foot' }, btn('Copy approved as table', () => copyApprovedTsv(c, inDay))) : null);
}

function renderClient(c, pb, stats, t) {
  const p = c.profile;
  const field = (label, key, type = 'text') => el('label', { class: 'field' }, label,
    el('input', { class: 'in', type, value: c[key] ?? '', onchange: (e) => { c[key] = type === 'number' ? Math.max(1, Number(e.target.value) || 10) : e.target.value.trim(); commit(); } }));
  const json = el('textarea', { class: 'in mid mono', value: p ? JSON.stringify(p, null, 2) : '' });
  const saveJson = () => {
    try { c.profile = normalizeProfile(JSON.parse(json.value)); c.profileUpdatedAt = Date.now(); commit(); toast('Profile saved'); }
    catch (e) { toast('Invalid JSON: ' + e.message, true); }
  };
  const line = (label, node) => el('div', { class: 'kv' }, el('div', { class: 'k', text: label }), el('div', { class: 'v' }, node));
  return el('main', {},
    el('section', { class: 'card' },
      field('Client name', 'name'),
      el('div', { class: 'two' }, field('Daily target', 'dailyTarget', 'number'), field('GPT project link', 'gptUrl')),
      safeUrl(c.gptUrl) ? el('div', { class: 'row' }, btn('Open client GPT', () => openUrl(c.gptUrl))) : null),
    el('section', { class: 'card' },
      el('h3', { text: p ? 'Refresh the search profile' : 'Build the search profile' }),
      el('ol', { class: 'steps' },
        el('li', {}, 'Copy the intake prompt and send it in this client\'s GPT project.'),
        el('li', {}, 'Copy the GPT\'s whole reply and paste it back here.')),
      el('div', { class: 'row wrap' }, btn('1. Copy intake prompt', () => copy(intakePrompt(c), 'Intake prompt copied'), p ? '' : 'primary'), btn('2. Paste GPT reply', () => pasteDialog(), p ? '' : 'primary')),
      p ? el('p', { class: 'muted small', text: 'Profile last updated ' + new Date(c.profileUpdatedAt).toLocaleString() }) : null),
    p ? scoringCard(c) : null,
    p ? el('section', { class: 'card' },
      el('h3', { text: 'Brain' }),
      el('p', { class: 'muted', text: 'Give your brain model the full picture of this client and today\'s numbers. Paste its reply back with "Paste reply" and its commands update the profile and add searches.' }),
      el('div', { class: 'row wrap' },
        btn('Copy brain brief', () => copy(brainBrief(c, pb, stats, t), 'Brain brief copied')),
        btn('Copy debrief prompt', () => copy(refinePrompt(c, pb, stats), 'Debrief prompt copied')))) : null,
    p ? el('section', { class: 'card' },
      el('h3', { text: 'Search profile' }),
      p.headline ? el('p', { text: p.headline }) : null,
      line('Level', [p.seniority, p.years_experience ? p.years_experience + ' yrs' : ''].filter(Boolean).join(' · ') || '—'),
      line('Core titles', chips(p.titles.core, 'strong')),
      line('Adjacent', chips(p.titles.adjacent)),
      line('Stretch', chips(p.titles.stretch)),
      line('Locations', chips([...p.locations.map((l) => l.name + (l.mode !== 'any' ? ` (${l.mode})` : '')), p.remote_ok ? 'Remote OK' : ''].filter(Boolean))),
      line('Must-have skills', chips(p.skills.must)),
      line('Title exclusions', chips(p.title_exclude, 'neg')),
      line('Red-flag phrases', chips(p.red_flag_phrases, 'neg')),
      line('Target companies', chips(p.companies.target)),
      line('Avoid', chips(p.companies.avoid, 'neg')),
      p.market_intel.hubs.length ? line('Where the roles are', el('ul', { class: 'plain' }, p.market_intel.hubs.map((h) => el('li', {}, el('b', { text: h.location }), h.why ? ' — ' + h.why : '')))) : null,
      p.market_intel.employer_types.length ? line('Who is hiring', chips(p.market_intel.employer_types)) : null,
      p.market_intel.notes ? line('Notes', p.market_intel.notes) : null,
      p.vetting_rubric.length ? line('Vetting rubric', el('ul', { class: 'plain' }, p.vetting_rubric.map((r) => el('li', { text: r })))) : null,
      el('details', {}, el('summary', { text: 'Edit as JSON' }), json, el('div', { class: 'row end' }, btn('Save profile', saveJson, 'primary')))) : null,
    el('div', { class: 'row wrap foot' },
      p ? btn('Share setup with a teammate', () => shareClient(c), 'ghost') : null,
      btn('Delete client', () => {
        if (!confirm(`Delete ${c.name} and all their captured jobs?`)) return;
        S.clients = S.clients.filter((x) => x.id !== c.id); S.activeId = S.clients[0]?.id || null; V.screen = 'clients'; commit();
      }, 'ghost danger')));
}

function render() {
  const app = document.getElementById('app');
  const c = cur();
  if (!c || V.screen === 'clients') { app.replaceChildren(renderHeader(null), renderClients()); return; }
  const pb = buildPlaybook(c);
  const stats = searchStats(c, today());
  const t = todayStats(c);
  const body = V.tab === 'searches' ? renderSearches(c, pb, stats)
    : V.tab === 'jobs' ? renderJobs(c, t)
    : V.tab === 'client' ? renderClient(c, pb, stats, t)
    : renderToday(c, pb, stats, t);
  const y = document.scrollingElement?.scrollTop || 0;
  app.replaceChildren(renderHeader(c), body);
  if (document.scrollingElement) document.scrollingElement.scrollTop = y;
}

// ---------- boot ----------
if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => { if (msg?.type === 'capture-job') captureFromTab(); if (msg?.type === 'sync-now' && S) doSync(false); });
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

load().then((state) => {
  S = state;
  S.sync = { ...emptySync(), ...(S.sync || {}) };
  if (!cur()) S.activeId = S.clients[0]?.id || null;
  if (!S.clients.length) V.screen = 'clients';
  // Ages move on while the panel is closed: waiting jobs are given the age they have now.
  if ([...S.clients.map(refresh), ...S.clients.map((c) => ageWaiting(c))].some(Boolean)) save(S);
  render();
  // While this panel is open it does the syncing; the background worker takes over when it closes.
  doSync(false);
  pumpSweep(); // continue a sweep that was running when the panel was last closed
  // Check for brain commands every 30 seconds, whether or not the window is in front.
  // Waiting jobs keep getting older; the list is drawn again only when that changes a score or verdict.
  setInterval(() => { if (S.clients.map((c) => ageWaiting(c)).some(Boolean)) commit(); doSync(false); }, 30000);
});
