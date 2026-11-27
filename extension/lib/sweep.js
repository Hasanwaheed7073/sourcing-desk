// Automatic LinkedIn sweep. Runs the client's last-24-hours searches in the user's own
// Chrome (where they are signed in to LinkedIn), reads every result, opens the ones
// that survive the title screen to fetch the description, and queues them for vetting.
// It works in small steps so the background worker can do it on its one-minute timer.
import { parsePosted, canonicalUrl, findDuplicate } from './score.js';
import { extractJob } from './extract.js';
import { screenJob } from './gptmodel.js';

const MAX_SEARCHES = 6;      // result pages read per sweep
const MAX_OPENED = 40;       // job pages opened per sweep
export const pace = { scale: 1 }; // tests set this to 0 so the human-speed pauses take no time
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * pace.scale));
const chunk = (a, n) => { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };

// Country-wide title searches. Title groups are small so LinkedIn's OR matching stays sharp.
export function sweepSearches(profile) {
  if (!profile) return [];
  const t = profile.titles || {};
  const groups = [...chunk(t.core || [], 3), ...chunk(t.adjacent || [], 3), ...chunk(t.stretch || [], 3)].slice(0, MAX_SEARCHES);
  const where = profile.country || (profile.locations || [])[0]?.name || '';
  return groups.map((g) => {
    const p = new URLSearchParams({ keywords: g.map((x) => `"${x}"`).join(' OR '), f_TPR: 'r86400', sortBy: 'DD' });
    // LinkedIn's newer search drops the location parameter and falls back to the account's
    // default country, so the place is also written into the search text, which it does honour.
    if (where) { p.set('keywords', p.get('keywords') + ' in ' + where); p.set('location', where); }
    return { label: g.join(', '), url: 'https://www.linkedin.com/jobs/search/?' + p.toString(), where };
  });
}

export function startSweep(c) {
  const queue = sweepSearches(c.profile);
  c.sweep = queue.length
    ? { status: 'running', startedAt: Date.now(), queue, pending: [], searchesTotal: queue.length, seen: 0, added: 0, skipped: 0, opened: 0, repaired: 0, note: '',
      // Jobs already waiting in the queue without a usable description get it fetched first.
      // A posting that gave nothing on two earlier sweeps has usually been taken down, so it is left alone.
      repair: c.jobs.filter((j) => ['captured', 'sent', 'maybe'].includes(j.status) && j.capturedAt > Date.now() - 3 * 864e5 && linkedInId(j.url)
        && badDescription(j.description) && (j.repairTries || 0) < 2).map((j) => j.id).slice(0, 45) }
    : { status: 'error', startedAt: Date.now(), finishedAt: Date.now(), queue: [], pending: [], seen: 0, added: 0, skipped: 0, opened: 0, note: 'This client has no search profile with titles yet.' };
  return c.sweep;
}

// True when LinkedIn clearly searched somewhere other than the place asked for.
const PLACE_ALIAS = [[/\b(uk|u\.k\.|great britain|britain|england|scotland|wales)\b/g, 'united kingdom'], [/\b(usa|u\.s\.a?\.?|us|america)\b/g, 'united states'], [/\buae\b/g, 'united arab emirates']];
const placeWords = (s) => {
  let t = String(s || '').toLowerCase();
  for (const [re, full] of PLACE_ALIAS) t = t.replace(re, full);
  return t.split(/[^a-z]+/).filter((w) => w.length > 3 && w !== 'united' && w !== 'area' && w !== 'greater');
};
export function wrongPlace(asked, shown) {
  const a = placeWords(asked), b = placeWords(shown);
  if (!a.length || !b.length) return false;
  return !a.some((w) => b.includes(w));
}

export const sweepRunning =(c) => c?.sweep?.status === 'running';

// Runs inside the LinkedIn results page (chrome.scripting.executeScript), so it must be
// self-contained. Scrolls the list to load every card, then returns them.
export async function extractCards() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const AGE = /(reposted\s+)?(just now|\d+\+?\s*(minute|min|hour|hr|day|week|month)s?\s+ago|yesterday)/i;
  const find = () => {
    const modern = [...document.querySelectorAll('[componentkey^="job-card-component-ref-"][role="button"]')];
    if (modern.length) return modern.map((el) => ({ el, id: el.getAttribute('componentkey').replace(/\D/g, '') }));
    return [...document.querySelectorAll('li[data-occludable-job-id], div[data-job-id]')]
      .map((el) => ({ el, id: el.getAttribute('data-occludable-job-id') || el.getAttribute('data-job-id') }));
  };
  let last = -1;
  for (let i = 0; i < 8; i++) {
    const cards = find();
    if (cards.length === last && i > 1) break;
    last = cards.length;
    cards[cards.length - 1]?.el.scrollIntoView({ block: 'end' });
    await wait(700);
  }
  const seen = new Set();
  const out = [];
  for (const { el, id } of find()) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const lines = [...new Set((el.innerText || '').split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean))]
      .filter((s) => !/^(selected,|viewed$|·$|promoted$|easy apply$|be an early applicant$|actively reviewing|\d+ school alumni|posted )/i.test(s) && !/\(verified job\)$/i.test(s));
    const age = (el.innerText || '').match(AGE);
    const rest = lines.filter((s) => !AGE.test(s));
    if (!rest[0]) continue;
    out.push({ id, title: rest[0].slice(0, 200), company: (rest[1] || '').slice(0, 120), location: (rest[2] || '').slice(0, 120), postedText: age ? age[0] : '' });
  }
  const signedOut = !out.length && /sign in|join now/i.test((document.body.innerText || '').slice(0, 3000));
  // The place LinkedIn actually searched, shown under the result count.
  const head = ((document.querySelector('main') || document.body).innerText || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 4);
  const place = head.find((s) => !/results?$/i.test(s) && !/promoted|how ai|^·$/i.test(s) && s.length < 60) || '';
  return { cards: out, signedOut, place };
}

// Runs inside a LinkedIn job page: waits until the "About the job" block has rendered.
export async function waitForJobPage() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const sel = '[componentkey^="JobDetails_AboutTheJob"], #job-details, .jobs-description__content, .show-more-less-html__markup';
  for (let i = 0; i < 16; i++) {
    const el = document.querySelector(sel);
    if (el && (el.innerText || el.textContent || '').trim().length > 200) return true;
    window.scrollBy(0, 500);
    await wait(500);
  }
  return false;
}

const JUNK = /show match details|use ai to assess how you fit|people clicked apply|tailor my resume/i;
export const badDescription = (d) => !d || d.length < 300 || JUNK.test(d);

// The public copy of a LinkedIn posting. `refused` is true when LinkedIn turned the request
// away for arriving too fast (HTTP 429), which is worth another try; anything else is not.
async function publicDescription(id) {
  try {
    const res = await fetch('https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/' + id, { credentials: 'omit', signal: AbortSignal.timeout(12000) });
    if (res.status === 429 || res.status === 999) return { text: '', refused: true };
    if (!res.ok) return { text: '', refused: false };
    const m = (await res.text()).match(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/);
    if (!m) return { text: '', refused: false };
    const ent = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" };
    return { refused: false, text: m[1].replace(/<\s*(br|\/p|\/li|\/h\d)\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, k) => ent[k])
      .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim().slice(0, 9000) };
  } catch { return { text: '', refused: false }; }
}

const linkedInId = (url) => (String(url || '').match(/linkedin\.com\/jobs\/view\/(?:[^/]*-)?(\d+)/) || [])[1] || '';

// Returns a real description for one LinkedIn job, or none. The public copy is tried first:
// it is one quick request and needs no tab. Only if that fails is the job page opened.
// These requests go strictly one at a time. Measured on 2026-11-28: three within a second
// had about half refused, while one roughly every 1.6 seconds had none refused. A refused
// request is retried after a pause, and the rest of the sweep leaves a longer gap.
async function readJob(tabId, id, sw) {
  await sleep((sw.gap || 900) + Math.random() * 700);
  let got = await publicDescription(id);
  for (let i = 0; got.refused && i < 2; i++) {
    sw.refused = (sw.refused || 0) + 1;
    sw.gap = Math.min(3000, (sw.gap || 900) + 700);
    await sleep(4000 + i * 4000 + Math.random() * 1000);
    got = await publicDescription(id);
  }
  let description = got.text;
  let page = null;
  if (badDescription(description)) {
    await go(tabId, `https://www.linkedin.com/jobs/view/${id}/`);
    try { await run(tabId, waitForJobPage); page = await run(tabId, extractJob); } catch { /* no description for this one */ }
    description = page?.description || '';
  }
  if (badDescription(description)) description = '';
  return { page, description };
}

async function go(tabId, url) {
  await new Promise((resolve) => {
    const done = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpdate); resolve(); };
    const onUpdate = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const timer = setTimeout(done, 15000);
    chrome.tabs.onUpdated.addListener(onUpdate);
    chrome.tabs.update(tabId, { url }).catch(done);
  });
  await sleep(1800 + Math.random() * 1400); // let the page render, and keep a human pace
}

async function sweepTab(sw) {
  if (sw.tabId != null) {
    try { await chrome.tabs.get(sw.tabId); return sw.tabId; } catch { /* the tab was closed */ }
  }
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
  sw.tabId = tab.id;
  return tab.id;
}

const run = async (tabId, func) => (await chrome.scripting.executeScript({ target: { tabId }, func }))[0]?.result;

function finish(sw, note) {
  sw.status = note && !sw.added && /sign|no search/i.test(note) ? 'error' : 'done';
  sw.note = note || '';
  sw.finishedAt = Date.now();
  sw.queue = []; sw.pending = []; sw.repair = [];
  if (sw.tabId != null) { chrome.tabs.remove(sw.tabId).catch(() => {}); sw.tabId = null; }
}

// Does as much of the sweep as fits in `budgetMs`, then returns. Call again until it reports done.
export async function sweepStep(c, budgetMs = 40000) {
  const sw = c.sweep;
  if (!sweepRunning(c)) return false;
  const until = Date.now() + budgetMs;
  try {
    const tabId = await sweepTab(sw);
    while (Date.now() < until && sw.status === 'running') {
      if (sw.repair?.length) {
        // Take the id first: shifting inside find() would use up the whole list on the first lookup.
        const repairId = sw.repair.shift();
        const job = c.jobs.find((x) => x.id === repairId);
        if (!job) continue;
        const { page, description } = await readJob(tabId, linkedInId(job.url), sw);
        sw.repairTried = (sw.repairTried || 0) + 1;
        if (description) {
          job.description = description;
          if (!job.postedText && page?.postedText) { job.postedText = page.postedText; job.postedHours = parsePosted(page.postedText); }
          job.screen = screenJob(job, c);
          sw.repaired++;
        } else job.repairTries = (job.repairTries || 0) + 1; // after two misses a later sweep stops trying
      } else if (sw.queue.length) {
        // Every result page is read before any job is opened, so the pages that do get
        // opened are the most promising of the whole sweep, not just of the first search.
        const search = sw.queue.shift();
        await go(tabId, search.url);
        const res = await run(tabId, extractCards);
        if (res?.signedOut) { finish(sw, 'LinkedIn is not signed in in this Chrome. Sign in to LinkedIn and run the sweep again.'); break; }
        if (wrongPlace(search.where, res?.place)) {
          sw.skipped += (res?.cards || []).length;
          sw.wrongPlace = (sw.wrongPlace || 0) + 1;
          sw.note = `LinkedIn searched "${res.place}" instead of "${search.where}" for ${sw.wrongPlace} search${sw.wrongPlace === 1 ? '' : 'es'}; those results were ignored.`;
          continue;
        }
        for (const card of res?.cards || []) {
          sw.seen++;
          const j = { url: `https://www.linkedin.com/jobs/view/${card.id}/`, title: card.title, company: card.company, location: card.location,
            postedText: card.postedText, postedHours: parsePosted(card.postedText), description: '' };
          const old = j.postedHours != null && j.postedHours > 30;
          const dup = findDuplicate(j, c.jobs) || sw.pending.some((p) => p.id === card.id);
          // With no description yet, a card is only dropped when even its best case cannot reach "maybe".
          const screen = old || dup ? null : screenJob(j, c);
          if (!screen || screen.verdict === 'skip') { sw.skipped++; continue; }
          sw.pending.push({ ...card, rank: screen.score + (screen.gpt ? screen.gpt.upper / 1000 : 0) });
        }
      } else if (sw.pending.length) {
        if (!sw.ranked) {
          sw.ranked = true;
          sw.pending.sort((a, b) => (b.rank || 0) - (a.rank || 0));
          sw.skipped += sw.pending.splice(MAX_OPENED).length; // one sweep opens the best 40 and no more
          continue;
        }
        const card = sw.pending.shift();
        const { page, description: desc } = await readJob(tabId, card.id, sw);
        sw.opened++;
        const j = {
          url: canonicalUrl(`https://www.linkedin.com/jobs/view/${card.id}/`),
          title: card.title, company: card.company || page?.company || '', location: card.location || page?.location || '',
          postedText: card.postedText || page?.postedText || '', applicants: page?.applicants || '', description: desc,
        };
        j.postedHours = parsePosted(j.postedText);
        j.remote = /\bremote\b/i.test(j.location);
        const screen = screenJob(j, c);
        if (screen.verdict === 'skip' || findDuplicate(j, c.jobs)) { sw.skipped++; continue; }
        c.jobs.push({ ...j, id: 'j' + Date.now().toString(36) + sw.opened, jid: 'J' + c.seq++, searchId: null, source: 'sweep',
          capturedAt: Date.now(), screen, status: 'captured' });
        sw.added++;
      } else {
        finish(sw, sw.seen ? '' : 'LinkedIn showed no results for these searches.');
      }
    }
  } catch (e) {
    sw.errors = (sw.errors || 0) + 1;
    sw.note = String(e?.message || e).slice(0, 200);
    if (sw.errors >= 3) finish(sw, 'Stopped after repeated errors: ' + sw.note);
  }
  return true;
}

// What the brain sees about the sweep.
export function sweepSummary(c) {
  const sw = c.sweep;
  if (!sw) return null;
  return {
    status: sw.status, started: new Date(sw.startedAt).toISOString(), finished: sw.finishedAt ? new Date(sw.finishedAt).toISOString() : null,
    searches_left: sw.queue.length, job_pages_left_to_open: sw.pending.length,
    results_seen: sw.seen, added_to_queue: sw.added, skipped: sw.skipped, job_pages_read: sw.opened || 0,
    descriptions_repaired: sw.repaired || 0, descriptions_repair_attempted: sw.repairTried || 0,
    descriptions_left_to_repair: sw.repair?.length || 0, requests_linkedin_refused: sw.refused || 0, note: sw.note || '',
  };
}
