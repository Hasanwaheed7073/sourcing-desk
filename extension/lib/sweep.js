// Automatic LinkedIn sweep. Runs the client's last-24-hours searches in the user's own
// Chrome (where they are signed in to LinkedIn), reads every result, ranks them, and
// fetches the description of the strongest from LinkedIn's public copy of each posting.
// It works in small steps so the background worker can do it on its one-minute timer,
// and writes its progress down as it goes so a stopped worker loses seconds, not the sweep.
import { parsePosted, canonicalUrl, findDuplicate, norm, has } from './score.js';
import { screenJob, ageWaiting } from './gptmodel.js';
import { linkedInId, noteListingIds, ageJob, remember, rememberJobs, pruneMemory } from './vacancy.js';
// The listing-age helpers lived here before vacancy.js; older callers still import them from this file.
export { noteListingIds, listingAgeDays, applyListingAge } from './vacancy.js';

const MAX_SEARCHES = 8;      // title searches per sweep
// LinkedIn shows 25 results a page, ranked by relevance, not by date, and a search for three
// titles over 24 hours runs to about 9 to 13 pages. Most results are old listings refreshed to look
// new; the new ones are spread through all the pages. Measured on 2026-11-29 for one search: 1 new
// listing in 25 on page 1, 4 on page 4, 4 on page 8. So a search is read to its last page.
const MAX_PAGES = 12;        // result pages read per search
const MAX_RESULT_PAGES = 45; // result pages read per sweep, all searches together
const MAX_OPENED = 40;       // job descriptions read per sweep
// A sweep still unfinished after this long is closed, so nothing stays "running" for ever. Reading
// every page took 12.7 minutes on a quiet Sunday night (2026-11-29); a busy weekday reads more.
const MAX_AGE = 40 * 60000;
// Tests set scale to 0 so the human-speed pauses take no time, and shorten tabMs.
export const pace = { scale: 1, tabMs: 25000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * pace.scale));
const chunk = (a, n) => { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };

// The last word of a job title, to tell titles from skills in a boolean string ("Junior Planner"
// is a title, "Primavera P6" is not).
const ROLE = /\b(?:engineer|manager|surveyor|co-?ordinator|planner|estimator|analyst|consultant|specialist|officer|assistant|designer|developer|technician|supervisor|administrator|controller|lead|director|architect|scientist|associate|executive|representative|agent|advisor|adviser|buyer|accountant|nurse|teacher|inspector|operator|foreman|graduate|trainee|clerk|writer|editor|producer|researcher|lecturer|therapist|pharmacist|solicitor|paralegal|recruiter|partner|owner|head|strategist|marketer|programmer|tester|auditor|actuary|economist|statistician|modeller|modeler|draughtsman|draftsman|technologist|physician|midwife|worker|chef|driver|mechanic|electrician|plumber|carpenter|joiner|operative|fitter|welder|receptionist|secretary|coach|instructor|trainer|practitioner)s?$/i;

// The titles a sweep searches for, in groups: each of the profile's title lists, then the titles
// the client's GPT wrote into its boolean search strings but not into those lists. (For one client
// these held "Junior Planner" and "Assistant Cost Manager", which its GPT scored 91 and 80, and
// the sweep had never searched for.) A title is left out when another title in the same search
// work covers it: a search for "Site Engineer" also finds "Graduate Site Engineer".
export function sweepTitleGroups(profile) {
  const t = profile?.titles || {};
  const banned = (profile?.title_exclude || []).map(norm).filter(Boolean);
  const ok = (x) => { const n = norm(x); return n && !banned.some((w) => has(n, w)); };
  const covered = (x, list) => list.some((y) => y !== x && norm(y) !== norm(x) && has(norm(x), norm(y)));
  const tidy = (list) => { const seen = new Set(); return list.filter((x) => { const n = norm(x); if (!ok(x) || seen.has(n)) return false; seen.add(n); return true; }); };
  const lists = [t.core, t.adjacent, t.stretch].map((l) => tidy(l || [])).map((l) => l.filter((x) => !covered(x, l)));
  const listed = lists.flat();
  const extra = tidy((profile?.boolean_strings || []).flatMap((b) => {
    const first = (String(b).match(/\(([^()]*)\)/) || [])[1] ?? String(b); // the first group of a boolean string names the titles
    return [...first.matchAll(/"([^"]{3,60})"/g)].map((m) => m[1].trim()).filter((x) => ROLE.test(x));
  })).filter((x) => !listed.some((y) => norm(y) === norm(x)) && !covered(x, listed));
  return [...lists, extra.filter((x) => !covered(x, extra))];
}

// Country-wide title searches. Title groups are small so LinkedIn's OR matching stays sharp.
export function sweepSearches(profile) {
  if (!profile) return [];
  const groups = sweepTitleGroups(profile).flatMap((l) => chunk(l, 3)).slice(0, MAX_SEARCHES);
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
  // Everything already known goes into the memory of vacancies first, and the jobs still waiting are
  // given the age they have now, so a role that has since become too old is not repaired below.
  pruneMemory(c);
  rememberJobs(c);
  ageWaiting(c);
  c.sweep = queue.length
    ? { status: 'running', startedAt: Date.now(), queue, pending: [], searchesTotal: queue.length, seen: 0, added: 0, skipped: 0, opened: 0, repaired: 0, note: '',
      // Jobs already waiting in the queue without a usable description get it fetched first, and
      // so do waiting jobs captured before applicant counts and LinkedIn's labels were read.
      // A posting that gave nothing on two earlier sweeps has usually been taken down, so it is left alone.
      repair: c.jobs.filter((j) => ['captured', 'sent', 'maybe'].includes(j.status) && j.capturedAt > Date.now() - 3 * 864e5 && linkedInId(j.url)
        && (badDescription(j.description) || (j.details == null && j.status !== 'maybe')) && (j.repairTries || 0) < 2
        && (j.status === 'maybe' || j.screen?.verdict !== 'skip' || j.force)).map((j) => j.id).slice(0, 45) }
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

const JUNK = /show match details|use ai to assess how you fit|people clicked apply|tailor my resume/i;
export const badDescription = (d) => !d || d.length < 300 || JUNK.test(d);

// The public copy of a LinkedIn posting. `refused` is true when LinkedIn turned the request
// away for arriving too fast (HTTP 429), which is worth another try; anything else is not.
// Besides the description it carries two things the client's GPT weighs: how many people have
// applied ("Over 200 applicants"), and LinkedIn's own labels for the posting (seniority level,
// employment type, industries), kept as one line in `details`.
export async function publicDescription(id) {
  const none = { text: '', applicants: '', details: '' };
  try {
    const res = await fetch('https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/' + id, { credentials: 'omit', signal: AbortSignal.timeout(12000) });
    if (res.status === 429 || res.status === 999) return { ...none, refused: true };
    if (!res.ok) return { ...none, refused: false };
    const html = await res.text();
    const ent = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" };
    const plain = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, k) => ent[k]).replace(/\s+/g, ' ').trim();
    const applicants = plain((html.match(/num-applicants__caption[^>]*>([\s\S]*?)</) || [])[1]).slice(0, 60);
    const details = [...html.matchAll(/description__job-criteria-subheader[^>]*>([\s\S]*?)<\/h3>\s*<span[^>]*>([\s\S]*?)<\/span>/g)]
      .map((x) => [plain(x[1]), plain(x[2])]).filter(([k, v]) => k && v && !/^not applicable$/i.test(v)).map(([k, v]) => `${k}: ${v}`).join('; ').slice(0, 300);
    const m = html.match(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/);
    const text = !m ? '' : m[1].replace(/<\s*(br|\/p|\/li|\/h\d)\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, k) => ent[k])
      .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim().slice(0, 9000);
    return { refused: false, text, applicants, details };
  } catch { return { ...none, refused: false }; }
}


// What the public copy of one LinkedIn job says: { description, applicants, details }.
// The description is '' when there is none.
// - One request at a time. Measured on 2026-11-28: three within a second had about half
//   refused, one roughly every 1.6 seconds had none refused. A refused request is retried
//   after a pause, and the rest of the sweep leaves a longer gap.
// - The job page itself is no longer opened in the background tab as a second attempt. On
//   2026-11-28 that took about 20 seconds per job and returned nothing in all 11 cases,
//   because LinkedIn does not render the description in a tab that is not on screen. A job
//   that gets no description here is queued without one and tried again by the next sweep.
async function readJob(id, sw, hooks) {
  await sleep((sw.gap || 900) + Math.random() * 700);
  let got = await publicDescription(id);
  for (let i = 0; got.refused && i < 2; i++) {
    sw.refused = (sw.refused || 0) + 1;
    sw.gap = Math.min(3000, (sw.gap || 900) + 700);
    await sleep(4000 + i * 4000 + Math.random() * 1000);
    await hooks.stop?.(); // an extension call during the long pause, which also keeps the background worker awake
    got = await publicDescription(id);
  }
  return { description: badDescription(got.text) ? '' : got.text, applicants: got.applicants || '', details: got.details || '' };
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

// Runs a function inside the sweep tab, with a hard stop. A page that never settles, or a tab
// Chrome has frozen, must not be able to hang the sweep (and with it the background worker).
const run = (tabId, func) => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), pace.tabMs);
  chrome.scripting.executeScript({ target: { tabId }, func })
    .then((r) => resolve(r?.[0]?.result ?? null), () => resolve(null))
    .finally(() => clearTimeout(timer));
});

function closeTab(sw) {
  if (sw.tabId != null) { chrome.tabs.remove(sw.tabId).catch(() => {}); sw.tabId = null; }
}

function finish(sw, note) {
  sw.status = note && !sw.added && /sign|no search|could not be read/i.test(note) ? 'error' : 'done';
  sw.note = note || '';
  sw.finishedAt = Date.now();
  sw.queue = []; sw.pending = []; sw.repair = [];
  closeTab(sw);
}

// Does as much of the sweep as fits in `budgetMs`, then returns. Call again until it reports done.
//   hooks.save()  writes the client data to storage. It is called before anything slow and
//                 every few seconds in between, so stopping part-way costs seconds of work.
//   hooks.stop()  returns true when someone else has taken over (a side panel that opened
//                 while the background worker was sweeping); the step then ends at once.
export async function sweepStep(c, budgetMs = 40000, hooks = {}) {
  const sw = c.sweep;
  if (!sweepRunning(c)) return false;
  if (Date.now() - sw.startedAt > MAX_AGE) { finish(sw, `Stopped: the sweep was still unfinished after ${MAX_AGE / 60000} minutes.`); return true; }
  const until = Date.now() + budgetMs;
  let saved = Date.now();
  const save = async (now) => { if (hooks.save && (now || Date.now() - saved > 8000)) { saved = Date.now(); await hooks.save(); } };
  try {
    while (Date.now() < until && sw.status === 'running') {
      if (await hooks.stop?.()) break;
      if (sw.repair?.length) {
        // Take the id first: shifting inside find() would use up the whole list on the first lookup.
        const repairId = sw.repair.shift();
        const job = c.jobs.find((x) => x.id === repairId);
        if (!job) continue;
        const read = await readJob(linkedInId(job.url), sw, hooks);
        sw.repairTried = (sw.repairTried || 0) + 1;
        if (read.applicants) job.applicants = read.applicants;
        if (read.description) {
          job.description = read.description;
          job.details = read.details; // '' when the posting has no labels, so it is not asked for again
          job.screen = screenJob(job, c);
          sw.repaired++;
        } else job.repairTries = (job.repairTries || 0) + 1; // after two misses a later sweep stops trying
        await save();
      } else if (sw.queue.length) {
        // Every result page is read before any description is fetched, so the roles that get
        // one are the most promising of the whole sweep, not just of the first search or page.
        const search = sw.queue.shift();
        const tabId = await sweepTab(sw);
        await save(true); // the search is off the list and the tab is on record before the slow part
        if ((search.page || 1) > 1) await sleep(1500 + Math.random() * 2500); // paging on, at a person's pace
        await go(tabId, search.url);
        const res = await run(tabId, extractCards);
        // The results on this page that no earlier page of this sweep has shown.
        const usable = !!res && !res.signedOut && !wrongPlace(search.where, res.place);
        const known = new Set(sw.ids || []);
        const fresh = usable ? (res.cards || []).filter((x) => !known.has(String(x.id))) : [];
        const tally = usable ? (sw.yields ||= {})[search.label] ||= { pages: 0, results: 0, fresh: 0, added: 0 } : null;
        if (usable) {
          sw.pages = (sw.pages || 0) + 1;
          tally.pages++;
          tally.results += fresh.length;
          sw.ids = [...(sw.ids || []), ...fresh.map((x) => String(x.id))];
          // A full page of results not seen before means the search has more. Its next page joins the
          // end of the list, so the first page of every search is read before the second of any.
          const page = search.page || 1;
          if ((res.cards || []).length >= 20 && fresh.length >= 5 && page < MAX_PAGES && sw.pages + sw.queue.length < MAX_RESULT_PAGES) {
            const next = new URL(search.url);
            next.searchParams.set('start', String(page * 25));
            sw.queue.push({ ...search, url: next.toString(), page: page + 1 });
            sw.searchesTotal++;
          }
        }
        if (!sw.queue.length) closeTab(sw); // the tab is only needed for result pages
        if (!res) { sw.unread = (sw.unread || 0) + 1; continue; }
        if (res?.signedOut) { finish(sw, 'LinkedIn is not signed in in this Chrome. Sign in to LinkedIn and run the sweep again.'); break; }
        if (wrongPlace(search.where, res?.place)) {
          sw.skipped += (res?.cards || []).length;
          sw.wrongPlace = (sw.wrongPlace || 0) + 1;
          sw.note = `LinkedIn searched "${res.place}" instead of "${search.where}" for ${sw.wrongPlace} search${sw.wrongPlace === 1 ? '' : 'es'}; those results were ignored.`;
          continue;
        }
        noteListingIds(c, fresh.map((x) => x.id));
        const now = Date.now();
        const cardJobs = fresh.map((card) => ({ url: `https://www.linkedin.com/jobs/view/${card.id}/`, title: card.title, company: card.company, location: card.location,
          postedText: card.postedText, postedHours: parsePosted(card.postedText), description: '' }));
        // Every result is remembered, read or not, so that a vacancy re-listed under a new number
        // on a later day is recognised as the old vacancy it is.
        cardJobs.forEach((j, k) => remember(c, j, fresh[k].id, now));
        for (const [k, card] of fresh.entries()) {
          sw.seen++;
          const j = cardJobs[k];
          // A fresh label on a vacancy that is older than it says: a listing whose number shows it is
          // days old, or a vacancy this tool already saw more than a day ago (under this listing or another).
          const age = ageJob(c, j, now);
          if (age.old && age.from === 'listing') sw.stale = (sw.stale || 0) + 1;
          if (age.old && (age.from === 'seen' || age.from === 'gpt')) sw.relisted = (sw.relisted || 0) + 1;
          const old = age.old;
          const dup = findDuplicate(j, c.jobs);
          // With no description yet, a card is only dropped when even its best case cannot reach "maybe".
          const screen = old || dup ? null : screenJob(j, c);
          if (!screen || screen.verdict === 'skip') { sw.skipped++; continue; }
          if (tally) tally.fresh++;
          sw.pending.push({ ...card, from: search.label, rank: screen.score + (screen.gpt ? screen.gpt.upper / 1000 : 0) });
        }
      } else if (!sw.aged) {
        // With every result page read, the newest listing number is known: jobs already waiting are
        // checked against it too, so one that turns out to be an old listing stops taking a vetting slot.
        sw.aged = true;
        ageWaiting(c);
      } else if (sw.pending.length) {
        if (!sw.ranked) {
          sw.ranked = true;
          sw.pending.sort((a, b) => (b.rank || 0) - (a.rank || 0));
          sw.skipped += sw.pending.splice(MAX_OPENED).length; // one sweep opens the best 40 and no more
          continue;
        }
        const card = sw.pending.shift();
        const read = await readJob(card.id, sw, hooks);
        sw.opened++;
        const j = {
          url: canonicalUrl(`https://www.linkedin.com/jobs/view/${card.id}/`),
          title: card.title, company: card.company || '', location: card.location || '',
          postedText: card.postedText || '', applicants: read.applicants, details: read.details, description: read.description,
        };
        j.postedHours = parsePosted(j.postedText);
        ageJob(c, j);
        j.remote = /\bremote\b/i.test(j.location);
        const screen = screenJob(j, c);
        if (screen.verdict === 'skip' || findDuplicate(j, c.jobs)) { sw.skipped++; continue; }
        c.jobs.push({ ...j, id: 'j' + Date.now().toString(36) + sw.opened, jid: 'J' + c.seq++, searchId: null, source: 'sweep',
          capturedAt: Date.now(), screen, status: 'captured' });
        sw.added++;
        if (card.from && sw.yields?.[card.from]) sw.yields[card.from].added++;
        await save();
      } else {
        const unread = sw.unread ? `${sw.unread} of ${sw.searchesTotal} LinkedIn search pages could not be read.` : '';
        finish(sw, sw.seen ? [sw.note, unread].filter(Boolean).join(' ')
          : unread ? 'The LinkedIn search pages could not be read. Check that LinkedIn opens in this Chrome, then run the sweep again.'
          : 'LinkedIn showed no results for these searches.');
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
    result_pages_read: sw.pages || 0,
    // What each search brought: result pages read, results not seen earlier in the sweep, new listings
    // worth a description (not old, not already in the list), and roles added.
    searches: Object.entries(sw.yields || {}).map(([label, y]) => ({ label, ...y })),
    results_seen: sw.seen, added_to_queue: sw.added, skipped: sw.skipped, job_pages_read: sw.opened || 0,
    descriptions_repaired: sw.repaired || 0, descriptions_repair_attempted: sw.repairTried || 0,
    descriptions_left_to_repair: sw.repair?.length || 0, requests_linkedin_refused: sw.refused || 0,
    search_pages_unread: sw.unread || 0, listings_older_than_their_label: sw.stale || 0, vacancies_seen_more_than_a_day_before: sw.relisted || 0,
    vacancies_remembered: Object.keys(c.vacancies || {}).length, note: sw.note || '',
  };
}
