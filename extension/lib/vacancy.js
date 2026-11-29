// How old a vacancy really is.
//
// "2 hours ago" on a LinkedIn result is not the age of the job. Three things make it older:
//   1. the listing was refreshed: its number shows when it was really created;
//   2. the vacancy was re-listed under a new number: this tool saw it earlier under another one;
//   3. the client's GPT found the original advert elsewhere and said so in a verdict.
// And a job waiting for a verdict keeps getting older after it was found.
import { parsePosted, vacancyKey } from './score.js';

export { vacancyKey };

export const linkedInId = (url) => (String(url || '').match(/linkedin\.com\/jobs\/view\/(?:[^/]*-)?(\d+)/) || [])[1] || '';

// ----- 1. the listing's number -----
// LinkedIn numbers its listings in the order they are created and a refreshed listing keeps its
// number, so the gap to the newest number seen tells how old a listing is. How fast the numbers
// grow was first taken from dates the client's GPT quoted from employer sites, which gave 4
// million a day. That was ten times too fast: an employer site's date is a re-publication, later
// than the LinkedIn listing. LinkedIn's own public search dates each listing (posted or last
// refreshed, so it was created on or before that date): measured on 2026-11-28, the numbers grew
// by at most 0.37 to 0.43 million a day over the ten weeks before, and the newest number seen grew
// by 0.18 million in the last day. The highest of those is used until the tool has measured its
// own rate over two days or more, so an estimated age is never more than the real one.
const ID_RATE = 4e5;           // listing numbers per day, until measured
export const STALE_DAYS = 1.5; // from here on a listing is not "posted in the last 24 hours", whatever its label says

// Remembers the highest listing number seen, with when it was seen (one mark every few hours,
// two weeks of them), to measure how fast the numbers grow.
export function noteListingIds(c, ids, now = Date.now()) {
  const top = Math.max(c.idTop || 0, ...ids.map(Number).filter((n) => n > 0));
  if (!(top > 0)) return;
  c.idTop = top;
  const marks = (c.idSeen || []).filter((m) => now - m.t < 14 * 864e5);
  const last = marks[marks.length - 1];
  if (!last || now - last.t >= 3 * 36e5) marks.push({ t: now, top });
  else last.top = Math.max(last.top, top);
  c.idSeen = marks;
  delete c.idMarks; // the day-by-day marks of 0.5.x, which could not measure a low rate
}
// Over the longest stretch on record, at least two days: a single day can be a quiet weekend.
function idRate(c) {
  const m = c.idSeen || [];
  if (m.length < 2) return ID_RATE;
  const a = m[0], b = m[m.length - 1], days = (b.t - a.t) / 864e5;
  if (days < 2 || !(b.top > a.top)) return ID_RATE;
  return Math.max(1e5, Math.min(1e6, (b.top - a.top) / days));
}
// Days since a LinkedIn listing was created, judged by its number; null when it cannot be told.
export function listingAgeDays(c, id) {
  const n = Number(id);
  if (!(n > 0) || !(c.idTop > 0)) return null;
  return Math.max(0, Math.round(((c.idTop - n) / idRate(c)) * 10) / 10);
}

// ----- 2. every vacancy this tool has seen -----
// Keyed by vacancyKey (score.js): employer, title and town.
const MEMORY_DAYS = 21;    // a vacancy not seen for this long is forgotten (the GPT has quoted adverts three weeks old)
const MEMORY_MAX = 8000;   // vacancies remembered per client at most (about 1 MB)
const minute = (ms) => Math.floor(ms / 6e4);

// Notes one sighting. c.vacancies[key] = { f: on LinkedIn since at least, l: last seen (minutes),
// i: oldest listing number, g: date the GPT gave }. A result seen labelled "10 hours ago" was on
// LinkedIn ten hours before it was seen.
export function remember(c, job, id, at = Date.now()) {
  const key = vacancyKey(job);
  if (!key) return null;
  const m = (c.vacancies ||= {});
  const label = job.postedBase != null ? job.postedBase : parsePosted(job.postedText, at);
  const t = minute(at - (Number.isFinite(label) && label > 0 ? label * 36e5 : 0));
  const e = m[key] || (m[key] = { f: t, l: t, i: 0 });
  if (t < e.f) e.f = t;
  if (minute(at) > e.l) e.l = minute(at);
  const n = Number(id) || 0;
  if (n > 0 && (!e.i || n < e.i)) e.i = n;
  return e;
}
export const recall = (c, job) => (c.vacancies || {})[vacancyKey(job)] || null;

// ----- 3. dates the client's GPT found -----
// A GPT that checks employer sites writes things like "the original listing was published on
// 25 November", "advertised on 12 November 2026", "a posting date of 26 November 2026" or
// "an identical advertisement was indexed three weeks ago". The earliest such date before the
// verdict is the oldest known advert of the vacancy. Future dates (closing dates, start dates)
// and dates without a day ("an October deadline") are ignored.
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const COUNT = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const ADVERT = '(?:publish|advertis|post(?:ed|ing)|listed|listing date|indexed|identified|created|went live|opened)';
export function advertisedSince(text, at) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, ' ');
  let best = null;
  const keep = (ms) => { if (Number.isFinite(ms) && ms < at - 36e5 && ms > at - 180 * 864e5 && (best == null || ms < best)) best = ms; };
  const dated = new RegExp(ADVERT + "[a-z ']{0,40}?\\b(\\d{1,2})(?:st|nd|rd|th)? (" + MONTHS.join('|') + ')(?:,? (\\d{4}))?', 'g');
  for (const m of t.matchAll(dated)) {
    const year = m[3] ? Number(m[3]) : new Date(at).getUTCFullYear();
    let ms = Date.UTC(year, MONTHS.indexOf(m[2]), Number(m[1]));
    if (!m[3] && ms > at + 864e5) ms = Date.UTC(year - 1, MONTHS.indexOf(m[2]), Number(m[1]));
    keep(ms);
  }
  for (const m of t.matchAll(new RegExp(ADVERT + '[a-z ,:]{0,40}?\\b(\\d{4})-(\\d{2})-(\\d{2})', 'g'))) keep(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const ago = new RegExp(ADVERT + "[a-z ,']{0,40}?\\b(\\d{1,2}|" + Object.keys(COUNT).join('|') + ') (day|week|month)s? ago', 'g');
  for (const m of t.matchAll(ago)) {
    const n = /\d/.test(m[1]) ? Number(m[1]) : COUNT[m[1]];
    keep(at - n * { day: 1, week: 7, month: 30 }[m[2]] * 864e5);
  }
  return best;
}
export function noteVerdictDates(c, job) {
  if (!job?.vet) return;
  const at = job.vettedAt || job.capturedAt || Date.now();
  const since = advertisedSince(`${job.vet.reason || ''} ${job.vet.risks || ''}`, at);
  if (since == null) return;
  const e = remember(c, job, linkedInId(job.url), job.capturedAt || at);
  if (e && (!e.g || minute(since) < e.g)) e.g = minute(since);
}

// Everything the tool already knows: the jobs it has captured, and what the GPT said about them.
export function rememberJobs(c, now = Date.now()) {
  for (const j of c.jobs || []) {
    remember(c, j, linkedInId(j.url), j.capturedAt || now);
    noteVerdictDates(c, j);
  }
}
export function pruneMemory(c, now = Date.now()) {
  const m = c.vacancies;
  if (!m) return;
  const cut = minute(now - MEMORY_DAYS * 864e5);
  let keys = Object.keys(m).filter((k) => m[k].l >= cut);
  if (keys.length > MEMORY_MAX) keys = keys.sort((a, b) => m[b].l - m[a].l).slice(0, MEMORY_MAX);
  if (keys.length !== Object.keys(m).length) c.vacancies = Object.fromEntries(keys.map((k) => [k, m[k]]));
}

// ----- putting it together -----
const span = (h) => (h < 36 ? `${Math.round(h)} hours` : `${Math.round(h / 24)} days`);
const day = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

// LinkedIn's label at the time the job was found, plus the time it has been waiting since.
function labelHours(j, now) {
  const at = j.capturedAt || now;
  const base = j.postedBase !== undefined ? j.postedBase : parsePosted(j.postedText, at) ?? (Number.isFinite(j.postedHours) ? j.postedHours : null);
  return base == null ? null : base + Math.max(0, (now - at) / 3.6e6);
}

// The oldest the evidence says the vacancy is: { hours, from: label | listing | seen | gpt, note, short }.
export function trueAge(c, job, now = Date.now()) {
  const id = Number(linkedInId(job.url)) || 0;
  let best = null;
  const take = (hours, from, note, short) => { if (Number.isFinite(hours) && hours >= 0 && (!best || hours > best.hours + 0.5)) best = { hours, from, note, short }; };
  const label = labelHours(job, now);
  take(label, 'label', '', '');
  const days = listingAgeDays(c, id);
  if (days != null && days >= STALE_DAYS) take(days * 24, 'listing', `by its listing number, this listing was created about ${Math.round(days)} days ago`, `listing about ${Math.round(days)} days old`);
  const e = recall(c, job);
  if (e) {
    const older = e.i > 0 && id > 0 && e.i < id;
    const seen = (now - e.f * 6e4) / 3.6e6;
    // For the same listing, what was seen only counts when it says clearly more than the label does now:
    // LinkedIn rounds its labels to the hour, so "5 hours ago" and later "6 hours ago" are the same moment.
    if (seen >= 1 && (older || label == null || seen >= label + 3)) take(seen, 'seen', older ? `this tool saw the same vacancy before, under an older LinkedIn listing: it has been on LinkedIn for at least ${span(seen)}` : `this tool saw this listing before: it has been on LinkedIn for at least ${span(seen)}`,
      older ? `re-listed: at least ${span(seen)} old` : `seen before: at least ${span(seen)} old`);
    const d = older ? listingAgeDays(c, e.i) : null;
    if (d != null && d >= STALE_DAYS) take(d * 24, 'seen', `an older LinkedIn listing of the same vacancy was created about ${Math.round(d)} days ago`, `re-listed: older listing about ${Math.round(d)} days old`);
    if (e.g) take((now - e.g * 6e4) / 3.6e6, 'gpt', `the client's GPT found it advertised on ${day(e.g * 6e4)}`, `GPT dated it ${day(e.g * 6e4)}`);
  }
  return best;
}

// Too old for a client who wants roles posted in the last 24 hours. A label is coarse ("1 day ago"
// covers 24 to 47 hours) and a listing number is an estimate, so both get some slack. What this
// tool saw itself, and what the GPT dated, are hard lower bounds.
export function isOld(age) {
  if (!age) return false;
  if (age.from === 'label') return age.hours > 30;
  if (age.from === 'listing') return age.hours >= STALE_DAYS * 24;
  return age.hours >= 24;
}

// Gives a job the age it has now. postedHours becomes that age; listedDays and ageNote say why
// it is older than its label. Returns { old, from }.
export function ageJob(c, j, now = Date.now()) {
  if (j.postedBase === undefined) j.postedBase = parsePosted(j.postedText, j.capturedAt || now) ?? (Number.isFinite(j.postedHours) ? j.postedHours : null);
  const age = trueAge(c, j, now);
  const days = listingAgeDays(c, linkedInId(j.url));
  if (days != null && days >= STALE_DAYS) j.listedDays = days;
  else delete j.listedDays;
  j.postedHours = age ? Math.round(age.hours) : null;
  if (age && age.from !== 'label') { j.ageNote = age.note; j.ageShort = age.short; } else { delete j.ageNote; delete j.ageShort; }
  return { old: isOld(age), from: age?.from || null };
}

// Kept for older callers: true when the listing's number says it is older than its label.
export function applyListingAge(c, j) {
  ageJob(c, j);
  return j.listedDays != null;
}
