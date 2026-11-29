// How old a vacancy really is.
//
// "2 hours ago" on a LinkedIn result is not the age of the job. Three things make it older:
//   1. the listing was refreshed: its number shows when it was really created;
//   2. the vacancy was re-listed under a new number: this tool saw it earlier under another one;
//   3. the client's GPT found the original advert elsewhere and said so in a verdict.
// And a job waiting for a verdict keeps getting older after it was found.
import { norm, parsePosted } from './score.js';

export const linkedInId = (url) => (String(url || '').match(/linkedin\.com\/jobs\/view\/(?:[^/]*-)?(\d+)/) || [])[1] || '';

// ----- 1. the listing's number -----
// LinkedIn numbers its listings in the order they are created and a refreshed listing keeps its
// number. Measured on 2026-11-28 against a client GPT that checks each employer's own site:
// listings it traced to 25 and 24 November were 8.7 and 15.5 million numbers behind the newest
// (2.2 and 3.9 days at 4 million a day), and one "indexed two weeks ago" was 34 million behind.
// Of 62 results labelled as posted within 24 hours, 24 were more than a day and a half old.
const ID_RATE = 4e6;           // listing numbers per day, used until the tool has measured its own
export const STALE_DAYS = 1.5; // from here on a listing is not "posted in the last 24 hours", whatever its label says

// Remembers the highest listing number seen, and one mark a day to measure how fast numbers grow.
export function noteListingIds(c, ids, now = Date.now()) {
  const top = Math.max(c.idTop || 0, ...ids.map(Number).filter((n) => n > 0));
  if (!(top > 0)) return;
  c.idTop = top;
  const day = Math.floor(now / 864e5);
  c.idMarks = [...(c.idMarks || []).filter((m) => m.day !== day), { day, top }].slice(-10);
}
function idRate(c) {
  const m = c.idMarks || [], perDay = [];
  for (let i = 1; i < m.length; i++) {
    const days = m[i].day - m[i - 1].day;
    if (days >= 1 && days <= 3 && m[i].top > m[i - 1].top) perDay.push((m[i].top - m[i - 1].top) / days);
  }
  if (perDay.length < 3) return ID_RATE;
  perDay.sort((a, b) => a - b);
  return Math.max(2e6, Math.min(7e6, perDay[perDay.length >> 1]));
}
// Days since a LinkedIn listing was created, judged by its number; null when it cannot be told.
export function listingAgeDays(c, id) {
  const n = Number(id);
  if (!(n > 0) || !(c.idTop > 0)) return null;
  return Math.max(0, Math.round(((c.idTop - n) / idRate(c)) * 10) / 10);
}

// ----- 2. every vacancy this tool has seen -----
// One vacancy, whatever listing it is under: employer, title and town. "Costain Group PLC" and
// "Costain" are one employer, "Greater London (On-site)" and "London Area" one town. A reference
// number in the title is kept, so "Site Engineer (13572)" and "(12639)" stay two vacancies. The
// same title from the same employer in the same town counts as the same vacancy, as the GPT
// treats it ("an identical advertisement was indexed three weeks ago").
const NOT_A_NAME = new Set(['ltd', 'limited', 'plc', 'llp', 'llc', 'inc', 'group', 'holdings', 'uk', 'ireland', 'and', 'the', 'in', 'co', 'company']);
function townOf(location) {
  const first = String(location || '').split(',')[0].replace(/\([^)]*\)/g, ' ');
  return norm(first).replace(/\b(?:greater|area|metropolitan|region|city of)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
export function vacancyKey(job) {
  const company = norm(job.company).split(' ').filter((w) => w && !NOT_A_NAME.has(w)).join(' ');
  const title = norm(job.title);
  return company && title ? `${company}|${title}|${townOf(job.location)}` : '';
}

const MEMORY_DAYS = 21;    // a vacancy not seen for this long is forgotten (the GPT has quoted adverts three weeks old)
const MEMORY_MAX = 8000;   // vacancies remembered per client at most (about 1 MB)
const minute = (ms) => Math.floor(ms / 6e4);

// Notes one sighting. c.vacancies[key] = { f: first seen, l: last seen (minutes), i: oldest listing number, g: date the GPT gave }
export function remember(c, job, id, at = Date.now()) {
  const key = vacancyKey(job);
  if (!key) return null;
  const m = (c.vacancies ||= {});
  const t = minute(at);
  const e = m[key] || (m[key] = { f: t, l: t, i: 0 });
  if (t < e.f) e.f = t;
  if (t > e.l) e.l = t;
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
  take(labelHours(job, now), 'label', '', '');
  const days = listingAgeDays(c, id);
  if (days != null && days >= STALE_DAYS) take(days * 24, 'listing', `by its listing number, this listing was created about ${Math.round(days)} days ago`, `listing about ${Math.round(days)} days old`);
  const e = recall(c, job);
  if (e) {
    const older = e.i > 0 && id > 0 && e.i < id;
    const seen = (now - e.f * 6e4) / 3.6e6;
    if (seen >= 1) take(seen, 'seen', older ? `this tool first saw the same vacancy ${span(seen)} ago, under an older LinkedIn listing` : `this tool first saw it ${span(seen)} ago`,
      older ? `re-listed: first seen ${span(seen)} ago` : `first seen ${span(seen)} ago`);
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
