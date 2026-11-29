// The client's GPT, written down as rules the extension can run by itself.
//
// The GPT is asked once how it scores roles for a client (scoringPrompt in prompts.js). Its
// answer, the "scoring model", is a list of weighted factors. Each factor has levels that are
// detected by plain phrase matching or by a built-in test on facts read from the posting.
// gptScore() runs those rules on a captured job to predict the fit score the GPT would give,
// before the job is sent to it. Every real verdict that comes back is then used to measure
// and correct the prediction (learn), so the numbers follow that GPT, not a general checklist.
import { norm, has, titleTier, placeHit, phraseIn, prescreen, SPONSOR_NO, SPONSOR_YES, yearsRequired } from './score.js';
import { ageJob, rememberJobs } from './vacancy.js';

const str = (v) => (v == null ? '' : String(v).trim());
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const r1 = (n) => Math.round(n * 10) / 10;
const mean = (xs) => xs.reduce((p, c) => p + c, 0) / xs.length;

function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  const s = String(v ?? '').replace(/,/g, '').replace(/[−–]/g, '-');
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return NaN;
  return Number(m[0]) * (/\d\s*k\b/i.test(s) ? 1000 : 1);
}

function strings(v) {
  const arr = Array.isArray(v) ? v : typeof v === 'string' && v.trim() ? v.split(/\s*[,;\n|]\s*/) : [];
  return arr.map((x) => (x && typeof x === 'object' ? str(x.name || x.label || x.text || x.phrase) : str(x))).filter(Boolean);
}

// Arrays pass through. A map such as { "london": 100, "leeds": 70 } becomes a list whose
// keys are both the label and the phrase to look for.
function rows(v) {
  if (Array.isArray(v)) return v.filter((x) => x != null);
  if (v && typeof v === 'object') {
    return Object.entries(v).map(([k, x]) => (x && typeof x === 'object' ? { name: k, label: k, ...x } : { label: k, match: [k], percent: x }));
  }
  return [];
}

// ---------- facts read from one posting ----------

// A phrase counts when it appears as whole words; a plural ending does not matter.
const hit = (hay, p) => has(hay, p) || has(hay, p + 's') || has(hay, p + 'es') || (p.length > 3 && p.endsWith('s') && has(hay, p.slice(0, -1)));

// For "count" factors (how many of the must-haves a posting names) a phrase of several words
// also counts when its words stand together with other endings: "cost estimating" for "cost estimation".
function named(s, field, p) {
  if (hit(s.text[field], p)) return true;
  const toks = p.split(' ');
  if (toks.length < 2) return false;
  s.words ||= {};
  s.words[field] ||= s.text[field].split(' ');
  return phraseIn(s.words[field], toks);
}

// Yearly pay named in the posting as { min, max }, or null. Hourly, daily, weekly and monthly
// rates are converted. Project budgets and bonuses are ignored.
export function salaryRange(text) {
  const t = String(text || '');
  const NUMBER = /^(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)/;
  const SUFFIX = /^\s?(k|m|bn|million|billion)(?![a-z])/i;
  const UNIT = /^\s*(?:per\s+|\/\s?|an?\s+|p\.?\s?)(hour|hr|h|day|d|week|wk|month|mo|annum|year|yr|a)\b/i;
  let top = null;
  for (const m of t.matchAll(/(?:£|\$|€|\b(?:gbp|usd|eur|aed|cad|aud)\s?)\s?(?=\d)/gi)) {
    let rest = t.slice(m.index + m[0].length, m.index + m[0].length + 90);
    const take = (re) => { const x = rest.match(re); if (x) rest = rest.slice(x[0].length); return x; };
    const a = take(NUMBER);
    if (!a) continue;
    let lo = Number(a[1].replace(/,/g, ''));
    const s1 = take(SUFFIX);
    let unit = take(UNIT);
    let hi = lo, s2 = null;
    const range = take(/^\s*(?:-|–|—|to)\s*(?:£|\$|€)?\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)/i);
    if (range) { hi = Number(range[1].replace(/,/g, '')); s2 = take(SUFFIX); unit = take(UNIT) || unit; }
    const big = (s) => s && !/^k$/i.test(s[1]);
    if (big(s1) || big(s2)) continue;
    if (s1) lo *= 1000;
    if (s2) hi *= 1000;
    if (range && !s1 && s2 && lo < 1000) lo *= 1000; // "£30-35k"
    if (!range) hi = lo;
    const u = unit ? unit[1].toLowerCase() : '';
    const mult = /^(hour|hr|h)$/.test(u) ? 2000 : /^(day|d)$/.test(u) ? 230 : /^(week|wk)$/.test(u) ? 50 : /^(month|mo)$/.test(u) ? 12 : 1;
    if (!u && Math.max(lo, hi) < 10000) continue; // a bare small amount is a bonus or an allowance
    lo *= mult; hi *= mult;
    if (Math.max(lo, hi) < 8000 || Math.max(lo, hi) > 600000) continue;
    const before = t.slice(Math.max(0, m.index - 60), m.index).toLowerCase();
    const after = rest.slice(0, 40).toLowerCase();
    const score = (u ? 2 : 0) + (/salary|\bpay\b|paying|compensation|remuneration|package|\brate\b|\bote\b|earn|base|basic|wage|stipend/.test(before) ? 2 : 0)
      + (range ? 1 : 0) + (/\+|plus|\bcar\b|bonus|benefits|package|dependent|depending|\bdoe\b|negotiable|pro rata/.test(after) ? 1 : 0);
    if (score >= 2 && (!top || score > top.score)) top = { min: Math.min(lo, hi), max: Math.max(lo, hi), score };
  }
  return top ? { min: Math.round(top.min), max: Math.round(top.max) } : null;
}

function workMode(job, raw, hasDesc) {
  const pick = (t) => (/\bhybrid\b/i.test(t) ? 'hybrid'
    : /\bremote\b|work(?:ing)? from home|home[- ]based|\bwfh\b/i.test(t) ? 'remote'
    : /\bon[- ]?site\b|site[- ]based|office[- ]based|in[- ]office/i.test(t) ? 'onsite' : null);
  return pick(`${job.location || ''} ${job.title || ''}`) || pick(raw) || (hasDesc ? 'onsite' : null);
}

// Wording that marks a role as a contract rather than a permanent job.
const CONTRACT = /\b(?:fixed[- ]term|ftc|\d+[- ]?(?:month|week)s?(?: rolling| initial)? contract|contract (?:role|position|opportunity|basis|length|duration|assignment)|temporary (?:role|position|contract|assignment)|temp to perm|day rate|(?:inside|outside) ir35|maternity cover|interim (?:role|position|contract|assignment|cover))\b/i;

// Everything the rules can ask about a posting. `complete` says which text fields were
// actually captured: a phrase that is not found in a missing description is unknown, not absent.
export function signals(job, profile) {
  const p = profile || {};
  const raw = String(job.description || '');
  const hasDesc = raw.trim().length >= 200;
  // `details` are LinkedIn's own labels for the posting: seniority level, employment type, industries.
  const text = { title: norm(job.title), company: norm(job.company), location: norm(job.location), details: norm(job.details), description: norm(raw) };
  text.any = `${text.title} | ${text.company} | ${text.location} | ${text.details} | ${text.description}`;

  const remote = !!job.remote || /\bremote\b/i.test(`${job.location || ''} ${job.title || ''}`);
  const named = (p.locations || []).some((l) => { const town = norm(String(l?.name || '').split(',')[0]); return town && town !== 'remote'; });
  const inLocation = remote && p.remote_ok ? true
    : !text.location || !named ? null
    : !!placeHit(job.location, p.locations, p.country);
  // "Over 200 applicants" means more than 200; "Be among the first 25 applicants" means 25 at most.
  const count = (String(job.applicants || '').replace(/,/g, '').match(/\d+/) || [])[0];
  const applicants = count ? Number(count) + (/over|more than|\d\+/i.test(job.applicants) ? 1 : 0) : null;
  const companies = p.companies || {};
  const employment = (String(job.details || '').match(/employment type:\s*([^;]+)/i) || [])[1] || '';
  const wording = `${job.title || ''}\n${raw}`;
  const contract = /contract|temporary/i.test(employment) || CONTRACT.test(wording) ? true
    : /\bpermanent\b/i.test(wording) || /full[- ]time/i.test(employment) || hasDesc ? false : null;

  return {
    text, hasDesc,
    complete: { title: true, company: !!text.company, location: !!text.location, details: !!text.details, description: hasDesc, any: hasDesc },
    hours: job.postedHours ?? null,
    reposted: /repost/i.test(job.postedText || ''),
    applicants,
    contract,
    years: hasDesc ? yearsRequired(raw) : null,
    salary: salaryRange(`${job.title || ''}\n${job.location || ''}\n${raw}`),
    sponsorship: SPONSOR_NO.test(raw) ? 'refused' : SPONSOR_YES.test(raw) ? 'offered' : hasDesc ? 'none' : null,
    mode: workMode(job, raw, hasDesc),
    title: titleTier(job.title, p.titles).tier,
    excludedWord: (p.title_exclude || []).find((w) => has(text.title, norm(w))) || '',
    redFlag: hasDesc ? (p.red_flag_phrases || []).find((w) => has(text.description, norm(w))) || '' : null,
    inLocation,
    targetCompany: !!text.company && (companies.target || []).some((c) => has(text.company, norm(c))),
    avoidCompany: !!text.company && (companies.avoid || []).some((c) => norm(c) === text.company || has(text.company, norm(c))),
  };
}

// ---------- built-in tests a rule can name under "when" ----------
// Each returns true, false, or null when the posting does not carry the fact.
const TESTS = {
  posted_within_hours: (s, n) => (s.hours == null ? null : s.hours <= n),
  posted_over_hours: (s, n) => (s.hours == null ? null : s.hours > n),
  posted_within_days: (s, n) => (s.hours == null ? null : s.hours <= n * 24),
  posted_over_days: (s, n) => (s.hours == null ? null : s.hours > n * 24),
  posting_age_unknown: (s) => s.hours == null,
  reposted: (s) => s.reposted,
  applicants_over: (s, n) => (s.applicants == null ? null : s.applicants > n),
  applicants_at_most: (s, n) => (s.applicants == null ? null : s.applicants <= n),
  years_required_over: (s, n) => (!s.hasDesc ? null : s.years != null && s.years > n),
  years_required_at_most: (s, n) => (!s.hasDesc ? null : s.years != null && s.years <= n),
  years_not_stated: (s) => (!s.hasDesc ? null : s.years == null),
  salary_below: (s, n) => (s.salary ? s.salary.max < n : s.hasDesc ? false : null),
  salary_at_least: (s, n) => (s.salary ? s.salary.max >= n : s.hasDesc ? false : null),
  salary_not_stated: (s) => (s.salary ? false : s.hasDesc ? true : null),
  sponsorship_refused: (s) => (s.sponsorship == null ? null : s.sponsorship === 'refused'),
  sponsorship_offered: (s) => (s.sponsorship == null ? null : s.sponsorship === 'offered'),
  sponsorship_not_mentioned: (s) => (s.sponsorship == null ? null : s.sponsorship === 'none'),
  remote: (s) => (s.mode == null ? null : s.mode === 'remote'),
  hybrid: (s) => (s.mode == null ? null : s.mode === 'hybrid'),
  onsite: (s) => (s.mode == null ? null : s.mode === 'onsite'),
  no_description: (s) => !s.hasDesc,
  contract_role: (s) => s.contract,
  permanent_role: (s) => (s.contract == null ? null : !s.contract),
  core_title: (s) => s.title === 'core',
  adjacent_title: (s) => s.title === 'adjacent',
  stretch_title: (s) => s.title === 'stretch',
  title_not_listed: (s) => s.title === 'none',
  excluded_title_word: (s) => !!s.excludedWord,
  red_flag_phrase: (s) => (s.redFlag == null ? null : !!s.redFlag),
  in_target_location: (s) => s.inLocation,
  outside_target_locations: (s) => (s.inLocation == null ? null : !s.inLocation),
  target_company: (s) => s.targetCompany,
  avoid_company: (s) => s.avoidCompany,
};
const NEEDS_NUMBER = new Set(['posted_within_hours', 'posted_over_hours', 'posted_within_days', 'posted_over_days', 'applicants_over', 'applicants_at_most',
  'years_required_over', 'years_required_at_most', 'salary_below', 'salary_at_least']);
// Other names a GPT tends to use for the same tests.
const ALIAS = {
  posted_within: 'posted_within_hours', posted_in_last_hours: 'posted_within_hours', posted_last_hours: 'posted_within_hours',
  posted_over: 'posted_over_hours', older_than_hours: 'posted_over_hours', posted_more_than_hours: 'posted_over_hours',
  posted_in_last_days: 'posted_within_days', older_than_days: 'posted_over_days', posted_more_than_days: 'posted_over_days',
  age_unknown: 'posting_age_unknown', is_reposted: 'reposted', repost: 'reposted',
  applicants_above: 'applicants_over', applicants_more_than: 'applicants_over', applicants_under: 'applicants_at_most', applicants_below: 'applicants_at_most',
  years_over: 'years_required_over', years_required_above: 'years_required_over', years_required_more_than: 'years_required_over',
  years_at_most: 'years_required_at_most', years_required_under: 'years_required_at_most', years_required_up_to: 'years_required_at_most',
  years_unknown: 'years_not_stated', years_required_not_stated: 'years_not_stated',
  salary_under: 'salary_below', salary_less_than: 'salary_below', salary_above: 'salary_at_least', salary_over: 'salary_at_least', salary_meets: 'salary_at_least',
  salary_missing: 'salary_not_stated', salary_unknown: 'salary_not_stated', no_salary: 'salary_not_stated',
  no_sponsorship: 'sponsorship_refused', sponsorship_not_offered: 'sponsorship_refused', sponsorship_available: 'sponsorship_offered', sponsorship_unknown: 'sponsorship_not_mentioned',
  is_remote: 'remote', fully_remote: 'remote', is_hybrid: 'hybrid', on_site: 'onsite', is_onsite: 'onsite',
  description_missing: 'no_description', missing_description: 'no_description',
  contract: 'contract_role', is_contract: 'contract_role', fixed_term: 'contract_role', temporary_role: 'contract_role', permanent: 'permanent_role', is_permanent: 'permanent_role',
  title_core: 'core_title', title_adjacent: 'adjacent_title', title_stretch: 'stretch_title', title_other: 'title_not_listed', other_title: 'title_not_listed',
  target_location: 'in_target_location', outside_target_location: 'outside_target_locations', out_of_area: 'outside_target_locations',
  company_target: 'target_company', company_avoid: 'avoid_company',
};
export const TEST_NAMES = Object.keys(TESTS);

// "posted_within_hours:24", "posted within 24 hours", ["remote", "salary_at_least: 30k"] -> tests
function parseTests(v) {
  const tests = [], unknown = [];
  const items = Array.isArray(v) ? v : str(v) ? str(v).split(/\s+(?:and|&&?)\s+/i) : [];
  for (const item of items) {
    const t = str(item).toLowerCase().replace(/[\s-]+/g, '_');
    if (!t) continue;
    const n = t.match(/\d[\d.,]*k?/);
    let name = t.replace(/\d[\d.,]*k?/, '').replace(/[^a-z_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    name = ALIAS[name] || name;
    const arg = n ? num(n[0]) : null;
    if (!TESTS[name] || (NEEDS_NUMBER.has(name) && !Number.isFinite(arg))) { unknown.push(str(item)); continue; }
    tests.push(NEEDS_NUMBER.has(name) ? { name, arg } : { name });
  }
  return { tests, unknown };
}

// ---------- reading the GPT's answer ----------
const FIELD = { title: 'title', job_title: 'title', company: 'company', company_name: 'company', employer: 'company', location: 'location',
  description: 'description', jd: 'description', job_description: 'description', any: 'any', all: 'any', anywhere: 'any', everything: 'any',
  details: 'details', labels: 'details', linkedin_labels: 'details', criteria: 'details' };
const field = (v) => FIELD[str(v).toLowerCase().replace(/\s+/g, '_')] || null;

// Filler copied from the example in the prompt is not a rule, and would match real postings by accident.
const FILLER = /^(phrase|another spelling|words that name it|exact phrases?|example|placeholder)$|phrases a job description/;
const phrases = (v) => [...new Set(strings(v).map(norm).filter((p) => p.length >= 2 && !FILLER.test(p)))];

// One detectable condition: phrases to find, built-in tests, or both (either is enough).
function rule(r, warnings, where) {
  if (typeof r === 'string') r = { label: r };
  r = r && typeof r === 'object' ? r : {};
  const label = str(r.label || r.name || r.case || r.rule || r.reason || r.description).slice(0, 90);
  const match = phrases(r.match ?? r.keywords ?? r.phrases ?? r.terms ?? r.examples ?? r.titles ?? r.values).slice(0, 80);
  const { tests, unknown } = parseTests(r.when ?? r.test ?? r.condition ?? r.if);
  for (const u of unknown) warnings.push(`${where}: the test "${u}" is not one the tool knows`);
  return { label, match, tests, field: field(r.looks_at ?? r.field ?? r.where ?? r.source) };
}
const detectable = (r) => r.match.length > 0 || r.tests.length > 0;

function factor(f, warnings) {
  f = f && typeof f === 'object' ? f : {};
  const name = str(f.name || f.factor || f.label || f.title || f.criterion).slice(0, 60);
  if (!name) return null;
  const weight = num(f.weight ?? f.weight_percent ?? f.max_points ?? f.points ?? f.max);
  const levelsIn = rows(f.levels ?? f.tiers ?? f.bands ?? f.options ?? f.cases ?? f.values);
  let levels = levelsIn.map((l) => {
    const base = rule(l, warnings, name);
    const o = l && typeof l === 'object' ? l : {};
    let percent = num(o.percent ?? o.pct ?? o.share ?? o.score ?? o.value);
    if (!Number.isFinite(percent) && Number.isFinite(num(o.points)) && weight > 0) percent = (num(o.points) / weight) * 100;
    return { ...base, percent };
  }).filter((l) => Number.isFinite(l.percent));
  // "0.7" style shares are turned into percentages.
  if (levels.length && levels.some((l) => l.percent > 0) && levels.every((l) => l.percent <= 1)) levels.forEach((l) => { l.percent *= 100; });
  levels.forEach((l) => { l.percent = clamp(Math.round(l.percent), 0, 100); });

  let def = num(f.default_percent ?? f.default ?? f.otherwise ?? f.unknown_percent ?? f.else);
  if (def > 0 && def < 1) def *= 100;
  // A level with nothing to detect it by is the "everything else" case.
  for (const l of levels.filter((x) => !detectable(x))) {
    if (!Number.isFinite(def)) def = l.percent;
    else warnings.push(`${name}: the level "${l.label || l.percent + '%'}" has no "match" phrases or "when" test, so it can never be detected`);
  }
  levels = levels.filter(detectable);

  const wantsCount = /count|share|ratio|coverage|proportion/i.test(str(f.type));
  let listed = phrases(f.match ?? f.keywords ?? f.phrases ?? f.must_have ?? f.items).slice(0, 60);
  if (wantsCount && !listed.length) listed = [...new Set(levels.flatMap((l) => l.match))];
  const type = wantsCount && listed.length ? 'count' : 'pick';
  if (wantsCount && type !== 'count') warnings.push(`${name}: a count factor needs a "match" list`);
  if (type === 'pick' && !levels.length) { warnings.push(`${name}: no level could be read, so this factor was left out`); return null; }

  let fullAt = num(f.full_marks_at ?? f.full_at ?? f.full_at_percent ?? f.threshold);
  if (fullAt > 0 && fullAt <= 1) fullAt *= 100;
  const best = levels.length ? Math.max(...levels.map((l) => l.percent)) : 100;
  return {
    name, weight, type,
    field: field(f.looks_at ?? f.field ?? f.where ?? f.source) || (type === 'count' ? 'description' : 'any'),
    def: clamp(Math.round(Number.isFinite(def) ? def : Math.min(50, best)), 0, 100),
    ...(type === 'count' ? { phrases: listed, fullAt: clamp(Math.round(Number.isFinite(fullAt) ? fullAt : 60), 10, 100) } : { levels }),
  };
}

// Accepts the GPT's reply (or anything shaped roughly like it) and returns the model the
// scorer runs. Throws when nothing usable is in it; smaller problems are kept in `warnings`.
export function normalizeModel(input) {
  const src = input?.scoring_model ?? input?.scoringModel ?? input?.model ?? input;
  if (!src || typeof src !== 'object' || Array.isArray(src)) throw new Error('No scoring model in that reply.');
  const warnings = [];
  let factors = rows(src.factors ?? src.criteria ?? src.dimensions).map((f) => factor(f, warnings)).filter(Boolean);
  const weighted = factors.filter((f) => f.weight > 0);
  if (!weighted.length) factors.forEach((f) => { f.weight = 1; });
  else {
    for (const f of factors) if (!(f.weight > 0)) warnings.push(`${f.name}: no weight given, so this factor was left out`);
    factors = weighted;
  }
  const total = factors.reduce((p, f) => p + f.weight, 0);
  if (!factors.length || !(total > 0)) throw new Error('The scoring model has no usable factors. Ask the GPT to send it again in the exact JSON shape.');
  factors.forEach((f) => { f.weight = r1((f.weight * 100) / total); });

  const th = src.thresholds || {};
  let apply = num(th.apply ?? th.apply_at ?? th.approve ?? src.apply_threshold);
  let maybe = num(th.maybe ?? th.maybe_at ?? th.borderline ?? src.maybe_threshold);
  apply = clamp(Math.round(Number.isFinite(apply) ? apply : 70), 1, 100);
  maybe = clamp(Math.round(Number.isFinite(maybe) ? maybe : apply - 15), 0, apply - 1);

  const all = rows(src.hard_blockers ?? src.blockers ?? src.deal_breakers).map((b) => rule(b, warnings, 'Hard blocker'));
  const blockers = all.filter(detectable);
  const manual = all.filter((b) => !detectable(b) && b.label).map((b) => b.label);
  for (const m of manual) warnings.push(`Hard blocker "${m}" has no "match" phrases or "when" test, so the tool cannot check it`);
  const caps = rows(src.caps ?? src.score_caps ?? src.limits).map((c) => ({ ...rule(c, warnings, 'Cap'), max: num(c?.max_score ?? c?.max ?? c?.cap ?? c?.limit) }))
    .filter((c) => detectable(c) && Number.isFinite(c.max)).map((c) => ({ ...c, max: clamp(Math.round(c.max), 0, 100) }));
  const adjustments = rows(src.adjustments ?? src.bonuses ?? src.modifiers).map((a) => {
    const o = a && typeof a === 'object' ? a : {};
    const penalty = num(o.penalty);
    const points = Number.isFinite(penalty) ? -Math.abs(penalty) : num(o.points ?? o.delta ?? o.bonus ?? o.adjust);
    return { ...rule(a, warnings, 'Adjustment'), points };
  }).filter((a) => detectable(a) && Number.isFinite(a.points) && a.points !== 0).map((a) => ({ ...a, points: clamp(Math.round(a.points), -40, 40) }));

  return { version: 1, thresholds: { apply, maybe }, factors, blockers, manual, caps, adjustments, notes: str(src.notes).slice(0, 800), warnings: warnings.slice(0, 15) };
}

// The stored model written back in the shape the GPT is asked to reply in.
export function exportModel(m) {
  const when = (tests) => tests.map((t) => t.name + (t.arg != null ? ':' + t.arg : '')).join(' and ');
  const out = (r) => ({ label: r.label, ...(r.match.length ? { match: r.match } : {}), ...(r.tests.length ? { when: when(r.tests) } : {}), ...(r.field ? { looks_at: r.field } : {}) });
  return { scoring_model: {
    thresholds: m.thresholds,
    factors: m.factors.map((f) => (f.type === 'count'
      ? { name: f.name, weight: f.weight, type: 'count', looks_at: f.field, full_marks_at: f.fullAt, default_percent: f.def, match: f.phrases }
      : { name: f.name, weight: f.weight, looks_at: f.field, default_percent: f.def, levels: f.levels.map((l) => ({ ...out(l), percent: l.percent })) })),
    hard_blockers: [...m.blockers.map(out), ...(m.manual || []).map((label) => ({ label }))],
    caps: m.caps.map((c) => ({ ...out(c), max_score: c.max })),
    adjustments: m.adjustments.map((a) => ({ ...out(a), points: a.points })),
    notes: m.notes || '',
  } };
}

// ---------- running the rules ----------
// Does a rule hold for a posting? true, false, or null when the posting does not say.
// A rule with both phrases and tests needs both: "title_not_listed" together with the phrase
// "quantity surveyor" means an unlisted quantity surveyor title, not every unlisted title.
function holds(r, s, fallbackField) {
  let unknown = false, evidence = '';
  if (r.match.length) {
    const f = r.field || fallbackField || 'any';
    const found = r.match.find((p) => hit(s.text[f], p));
    if (found) evidence = found;
    else if (s.complete[f]) return { ok: false, evidence: '' };
    else unknown = true;
  }
  if (r.tests.length) {
    const res = r.tests.map((t) => TESTS[t.name](s, t.arg));
    if (res.some((x) => x === false)) return { ok: false, evidence: '' };
    if (!res.every((x) => x === true)) unknown = true;
  }
  return { ok: unknown ? null : true, evidence };
}

// A rule about the description being missing ("no description: never above 25"). It is true of
// every search result before its description is fetched, so it says what the GPT would give
// if the job were sent as it is, not what the job is worth.
const aboutNoText = (r, s) => !s.hasDesc && r.tests.some((t) => t.name === 'no_description');

// The score the rules give one job.
//   raw      what the rules add up to, with unknown facts counted at each factor's default
//   asIs     the same with the rules about a missing description applied: what the GPT would
//            give if the job were sent without one (equal to raw when there is a description)
//   best     the most the job could still score once its unknown facts are known
//   blocked  hard blockers that fired. They decide the verdict (skip); the number stays what the
//            rules add up to, because that is what a GPT reports: 76 and skip.
export function gptScore(job, model, profile) {
  const s = signals(job, profile);
  const parts = [];
  let raw = 0, asIs = 0, best = 0, known = 0;
  for (const f of model.factors) {
    let percent, now, top, label = '', evidence = '', unknown = false;
    if (f.type === 'count') {
      const found = f.phrases.filter((p) => named(s, f.field, p));
      const got = Math.min(100, ((found.length / f.phrases.length) * 100 * 100) / f.fullAt);
      unknown = !s.complete[f.field];
      percent = now = unknown ? Math.max(got, f.def) : got;
      top = unknown ? 100 : got;
      label = `${found.length} of ${f.phrases.length} named`;
      evidence = found.slice(0, 4).join(', ');
    } else {
      let level = null, open = -1, noText = null;
      for (const l of f.levels) {
        const r = holds(l, s, f.field);
        if (r.ok === true && aboutNoText(l, s)) { noText ||= l; open = Math.max(open, ...f.levels.map((x) => x.percent)); continue; }
        if (r.ok === true) { level = l; evidence = r.evidence; break; }
        if (r.ok === null) open = Math.max(open, l.percent);
      }
      percent = level ? level.percent : f.def;
      now = noText ? noText.percent : percent;
      label = level ? level.label : '';
      unknown = !level && open >= 0;
      top = Math.max(percent, open);
    }
    const points = (f.weight * percent) / 100;
    raw += points;
    asIs += (f.weight * now) / 100;
    best += (f.weight * top) / 100;
    if (!unknown) known += f.weight;
    parts.push({ name: f.name, weight: f.weight, percent: Math.round(percent), points: r1(points), label, evidence, unknown });
  }
  const adjustments = [];
  for (const a of model.adjustments) {
    const r = holds(a, s, 'any');
    if (r.ok === true && aboutNoText(a, s)) asIs += a.points;
    else if (r.ok === true) { raw += a.points; asIs += a.points; best += a.points; adjustments.push({ label: a.label, points: a.points }); }
    else if (r.ok === null && a.points > 0) best += a.points;
  }
  const caps = [];
  for (const c of model.caps) {
    if (holds(c, s, 'any').ok !== true) continue;
    asIs = Math.min(asIs, c.max);
    if (aboutNoText(c, s)) continue;
    raw = Math.min(raw, c.max);
    best = Math.min(best, c.max);
    caps.push({ label: c.label, max: c.max });
  }
  const blocked = model.blockers.filter((b) => holds(b, s, 'any').ok === true && !aboutNoText(b, s)).map((b) => b.label || 'hard blocker');
  if (s.avoidCompany) blocked.push('company is on the avoid list');
  raw = clamp(Math.round(raw), 0, 100);
  asIs = clamp(Math.round(Math.min(asIs, raw)), 0, 100);
  best = blocked.length ? raw : clamp(Math.round(Math.max(raw, best)), 0, 100);
  return { raw, asIs, best, parts, adjustments, caps, blocked, coverage: Math.round(known) };
}

// ---------- learning from the GPT's real verdicts ----------

// Fits "real score = a x rule score + b" on jobs the GPT has scored. With few examples the
// correction is pulled towards "no correction", so three odd verdicts cannot swing everything.
export function calibrate(samples, thresholds) {
  const out = { n: samples.length, a: 1, b: 0, mae: null, maeRaw: null, agree: null, blockCap: null, cut: null };
  if (!samples.length) return out;
  const median = (xs) => { const v = [...xs].sort((p, q) => p - q); return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2; };
  // Some GPTs give a blocked role its ordinary number and say skip (76, skip). Others give it a
  // very low number. Which kind this one is shows in the blocked roles it has scored: when they
  // come out far lower than its other roles do against the rules, their number is capped.
  const open = samples.filter((s) => !s.blocked), shut = samples.filter((s) => s.blocked);
  const gap = (xs) => mean(xs.map((s) => s.actual - s.raw));
  if (shut.length >= 2 && gap(shut) <= (open.length >= 3 ? gap(open) : 0) - 15) out.blockCap = Math.round(median(shut.map((s) => s.actual)));
  const used = out.blockCap == null ? samples : open;
  if (used.length >= 3) {
    const xs = used.map((s) => s.raw), ys = used.map((s) => s.actual);
    const mx = mean(xs), my = mean(ys);
    const vx = mean(xs.map((x) => (x - mx) ** 2));
    const cov = mean(xs.map((x, i) => (x - mx) * (ys[i] - my)));
    const w = used.length / (used.length + 4);
    const slope = vx >= 25 ? clamp(cov / vx, 0.4, 1.6) : 1;
    out.a = Math.round((1 + w * (slope - 1)) * 1000) / 1000;
    out.b = r1(w * (my - out.a * mx));
  }
  const fix = (s) => { const v = clamp(out.a * s.raw + out.b, 0, 100); return s.blocked && out.blockCap != null ? Math.min(v, out.blockCap) : v; };
  out.maeRaw = r1(mean(samples.map((s) => Math.abs(s.actual - s.raw))));
  out.mae = r1(mean(samples.map((s) => Math.abs(s.actual - fix(s)))));
  // The straight-line correction is fitted to squared error and pulled towards "none", so on a
  // small set it can leave the roles further off than the rules alone. Then it is not used.
  if (out.mae > out.maeRaw) { out.a = 1; out.b = 0; out.mae = r1(mean(samples.map((s) => Math.abs(s.actual - fix(s))))); }

  // The scores from which this GPT really says maybe and apply, read off its own verdicts. They
  // can sit well above the thresholds it states: one GPT said "maybe from 60" and then gave
  // skip to 63 and 76 and maybe only to 78 and 82. Used for the "likely ..." label on a job.
  const yes = (v) => v === 'apply' || v === 'maybe';
  const best = (isIn) => {
    const ins = samples.filter((s) => isIn(s.verdict)), outs = samples.filter((s) => !isIn(s.verdict));
    if (ins.length < 2 || outs.length < 2 || samples.length < 8) return null;
    let top = null;
    const marks = [...new Set(samples.map((s) => s.actual))].sort((p, q) => p - q);
    for (let i = 1; i < marks.length; i++) {
      const t = Math.ceil((marks[i - 1] + marks[i]) / 2);
      const right = samples.filter((s) => (s.actual >= t) === isIn(s.verdict)).length;
      if (!top || right > top.right) top = { t, right };
    }
    return top && top.right >= samples.length * 0.8 ? top.t : null;
  };
  if (thresholds) {
    let apply = best((v) => v === 'apply') ?? thresholds.apply;
    // The apply line can only be read off roles the GPT approved. One that has scored ten roles
    // or more and approved none has no known apply line (101: "likely apply" is never shown).
    // A high score it skipped does not move the line: a real GPT gave 96 and skip, because a
    // hard rule the number does not carry (the vacancy was three days old) decided the verdict.
    if (samples.length >= 10 && !samples.some((s) => s.verdict === 'apply')) apply = 101;
    const maybe = Math.min(best(yes) ?? thresholds.maybe, apply - 1);
    if (apply !== thresholds.apply || maybe !== thresholds.maybe) out.cut = { apply, maybe };
    out.agree = Math.round(100 * mean(samples.map((s) => ((!s.blocked && fix(s) >= apply) === (s.verdict === 'apply') ? 1 : 0))));
  }
  return out;
}

const verdictOf = (j) => j.vet?.verdict || (j.status === 'approved' || j.status === 'applied' ? 'apply' : j.status === 'maybe' ? 'maybe' : 'skip');

// A verdict the GPT gave without seeing the job's description. It says nothing about how the
// GPT scores a posting it can read, so it is not used to measure the rules. (The flag is set
// when the verdict comes in; the wording check covers verdicts recorded before the flag existed.)
const BLIND = /description (?:is|was) (?:missing|not (?:available|provided|captured|included))|no (?:job )?description|without (?:a|the|its) (?:job )?description/i;
const vettedBlind = (j) => !!j.vet?.blind || BLIND.test(j.vet?.reason || '');

// Jobs the client's own GPT has scored, next to what the rules alone say about them.
function samples(c) {
  if (!c.model) return [];
  const scored = (c.jobs || []).filter((j) => j.vet && j.vet.by === 'gpt' && Number.isFinite(j.vet.score) && String(j.description || '').trim().length >= 200 && !vettedBlind(j))
    .sort((a, b) => (a.vettedAt || 0) - (b.vettedAt || 0)).slice(-80);
  const outOfTen = scored.length > 0 && scored.every((j) => j.vet.score <= 10);
  return scored.map((j) => {
    const r = gptScore(j, c.model, c.profile);
    return { job: j, r, raw: r.raw, blocked: r.blocked.length > 0, actual: clamp(j.vet.score * (outOfTen ? 10 : 1), 0, 100), verdict: verdictOf(j) };
  });
}

// Re-measures how well the rules predict this client's GPT. Call after verdicts arrive or the model changes.
export function learn(c) {
  if (!c.model) { delete c.calib; return null; }
  const got = samples(c);
  // A correction that arrived with a shared client setup stays until there is local evidence.
  if (got.length < 3 && c.calib?.shared) return c.calib;
  const fit = calibrate(got, c.model.thresholds);
  // When the GPT reports its points per factor, find the factors the rules get wrong.
  const drift = [];
  for (const f of c.model.factors) {
    const key = norm(f.name);
    const diffs = [];
    for (const s of got) {
      const given = s.job.vet.factors && Object.entries(s.job.vet.factors).find(([k]) => norm(k) === key);
      const part = s.r.parts.find((p) => p.name === f.name);
      if (given && part && Number.isFinite(given[1])) diffs.push(given[1] - part.points);
    }
    if (diffs.length < 3) continue;
    const bias = r1(mean(diffs));
    if (Math.abs(bias) >= Math.max(3, f.weight * 0.2)) drift.push({ name: f.name, weight: f.weight, bias, n: diffs.length });
  }
  c.calib = { ...fit, drift, forecast: forecast(c), at: Date.now() };
  c.modelUse = ruleUse(c);
  c.engineRev = ENGINE_REV;
  return c.calib;
}

// How far off the score shown before sending turned out to be, for roles the GPT has scored
// since the current rules were written. The rules were written without these answers, so this
// says how well they predict new roles; the fit on the roles they were written from does not.
//   n, mae, bias, big   for roles scored since the current rules were written (bias above zero:
//                       shown too high; big: how many were 15 points or more off)
//   recent         the same for the last 12 forecasts under any set of rules. A GPT often sends
//                  rewritten rules in the very reply that carries the verdicts, and the record of
//                  how the previous rules did must not vanish with them.
export function forecast(c) {
  const all = (c.jobs || []).filter((j) => j.vet?.by === 'gpt' && Number.isFinite(j.vet.score) && Number.isFinite(j.vet.predicted) && !vettedBlind(j))
    .sort((a, b) => (a.vettedAt || 0) - (b.vettedAt || 0));
  const stat = (rows) => ({ n: rows.length, mae: rows.length ? r1(mean(rows.map((j) => Math.abs(j.vet.score - j.vet.predicted)))) : null,
    bias: rows.length ? r1(mean(rows.map((j) => j.vet.predicted - j.vet.score))) : null,
    big: rows.filter((j) => Math.abs(j.vet.score - j.vet.predicted) >= 15).length });
  return { ...stat(all.filter((j) => (j.vettedAt || 0) > (c.modelAt || 0))), recent: stat(all.slice(-12)) };
}

// Bumped whenever the way rules are run or measured changes, so stored predictions and
// accuracy figures made by an older version are worked out again after an update.
export const ENGINE_REV = 7;
export function refresh(c) {
  if (!c?.model || c.engineRev === ENGINE_REV) return false;
  rememberJobs(c);
  learn(c);
  rescore(c);
  c.engineRev = ENGINE_REV;
  return true;
}

// How the rules behave on the postings the tool has read for this client: for each factor,
// how many postings fell on its default because no level matched, and which rules matched one
// posting or none. Rules a GPT writes from the handful of roles in front of it tend to quote
// those roles; this is what shows it, and it goes back to the GPT with the correction request.
export function ruleUse(c, limit = 80) {
  const jobs = (c.jobs || []).filter((j) => String(j.description || '').trim().length >= 200).slice(-limit);
  if (!c.model || jobs.length < 15) return null;
  const sig = jobs.map((j) => signals(j, c.profile));
  const fired = (r, field) => sig.filter((s) => holds(r, s, field).ok === true).length;
  const factors = [], rare = [];
  for (const f of c.model.factors) {
    if (f.type === 'count') continue;
    const counts = f.levels.map((l) => fired(l, f.field));
    const onDefault = sig.filter((s) => !f.levels.some((l) => holds(l, s, f.field).ok === true)).length;
    factors.push({ name: f.name, onDefault });
    f.levels.forEach((l, i) => { if (l.match.length && counts[i] <= 1) rare.push({ kind: 'level of ' + f.name, label: l.label, n: counts[i] }); });
  }
  for (const [kind, list] of [['cap', c.model.caps], ['blocker', c.model.blockers], ['adjustment', c.model.adjustments]]) {
    for (const r of list) { if (!r.match.length) continue; const n = fired(r, 'any'); if (n <= 1) rare.push({ kind, label: r.label, n }); }
  }
  return { postings: jobs.length, factors, rare: rare.slice(0, 30) };
}

// True when the scores shown before sending have been far enough off, over at least five roles
// since the current rules were written, for the GPT to be asked to correct them: more than 12
// points on average, or more than 10 with two clear misses it can be shown.
export function forecastsOff(c) {
  const fc = c?.calib?.forecast;
  return !!fc && fc.n >= 5 && (fc.mae > 12 || (fc.mae > 10 && fc.big >= 2));
}

// True when enough real scores disagree with the rules that the GPT should rewrite them.
export function drifting(c) {
  const cal = c?.calib;
  if (!c?.model || !cal) return false;
  // Forecasts count first: scores shown before the GPT answered that turned out far off.
  if (forecastsOff(c)) return true;
  return cal.n >= 5 && (cal.maeRaw > 12 || (cal.drift || []).length > 0);
}

// True when many of the rules have matched one posting or none of those the tool has read: they
// describe the handful of roles the GPT had in front of it, which is what a first answer looks
// like (18 of one real GPT's first rules did), and they say little about a new role.
export function overfit(c) {
  const use = c?.modelUse;
  return !!c?.model && !!use && use.postings >= 30 && use.rare.length >= 6;
}

// What the next vetting prompt should also ask this client's GPT for, so that learning how the
// GPT scores needs no step of its own:
//   'first'    its scoring rules, while the tool has none
//   'correct'  corrected rules, once the rules are off. The first set of rules is corrected
//              as soon as that shows, because the GPT wrote it without seeing how the tool
//              applies it. A corrected set is only questioned again after 5 new real scores.
//              Asked three times at most per set of rules.
//   null       nothing extra
export function modelAsk(c) {
  if (!c?.profile) return null;
  if (!c.model) return 'first';
  const fresh = (c.jobs || []).filter((j) => j.vet?.by === 'gpt' && Number.isFinite(j.vet.score) && (j.vettedAt || 0) > (c.modelAt || 0)).length;
  // The first set of rules is also rewritten once when it mostly describes the roles it was written from.
  const due = (drifting(c) && (fresh >= 5 || !c.modelRounds)) || (overfit(c) && !c.modelRounds);
  return due && (c.correctionAsks || 0) < 3 ? 'correct' : null;
}

// The jobs the rules predicted worst, with the breakdown, for the correction prompt.
export function mismatches(c, limit = 8) {
  const cal = c.calib || {};
  return samples(c).map((s) => {
    const fixed = Math.round(clamp((cal.a ?? 1) * s.raw + (cal.b ?? 0), 0, 100));
    const predicted = s.blocked && cal.blockCap != null ? Math.min(fixed, cal.blockCap) : fixed;
    return { jid: s.job.jid, title: s.job.title, company: s.job.company, location: s.job.location, predicted, rules: s.raw, actual: s.actual,
      verdict: s.verdict, reason: s.job.vet.reason || '', parts: s.r.parts, blocked: s.r.blocked, caps: s.r.caps, adjustments: s.r.adjustments, gap: Math.abs(s.actual - s.raw) };
  }).sort((a, b) => b.gap - a.gap).slice(0, limit);
}

// ---------- the screen shown on every job ----------

// Scores a job for a client. With a scoring model it predicts the GPT's score; without one it
// falls back to the general checklist in score.js. The shape is the same either way:
//   score    0-100 (the predicted GPT score when `gpt` is present)
//   verdict  vet | borderline | skip: whether the job is worth a vetting slot
//   reasons  the breakdown, for display
export function screenJob(job, client) {
  const model = client?.model, profile = client?.profile;
  if (!model || !profile) return prescreen(job, profile);
  const r = gptScore(job, model, profile);
  const cal = client.calib || {};
  const fix = (x) => Math.round(clamp((cal.a ?? 1) * x + (cal.b ?? 0), 0, 100));
  const blocked = r.blocked.length > 0;
  // A blocked job keeps the number the rules give it unless this GPT is known to mark blocked jobs down.
  const score = blocked && cal.blockCap != null ? Math.min(fix(r.raw), cal.blockCap) : fix(r.raw);
  const upper = blocked ? score : Math.max(score, fix(r.best));
  const th = model.thresholds;
  // Both the label and the decision whether a job is worth a vetting slot follow the scores
  // from which this GPT has really said maybe and apply, once there are enough verdicts to
  // tell. (They followed the stated thresholds for the slot at first. One GPT states "maybe
  // from 60", gives about 54 to any job at all through its defaults, and has never said maybe
  // below 78: every result of a sweep, a Sales Manager included, counted as worth sending.)
  const cut = cal.cut || th;
  // How far off a prediction can reasonably be: jobs within this margin still go to the GPT. The fit on
  // the roles the rules were written from flatters them, so it never counts for less than 8 points.
  const margin = clamp(Math.max(cal.mae ?? 8, cal.forecast?.recent?.n >= 3 ? cal.forecast.recent.mae : 8), 5, 15);
  const gptVerdict = blocked ? 'skip' : score >= cut.apply ? 'apply' : score >= cut.maybe ? 'maybe' : 'skip';
  const verdict = blocked || upper + margin < cut.maybe ? 'skip' : score + margin >= cut.apply ? 'vet' : 'borderline';
  // What the GPT would give the job if it were sent now, without its description.
  const asIs = r.asIs < r.raw ? Math.min(score, fix(r.asIs)) : null;

  const reasons = [];
  for (const b of r.blocked) reasons.push({ sign: '-', text: 'Blocker: ' + b });
  if (asIs != null) reasons.push({ sign: '!', text: `Sent without its description the GPT would give about ${asIs}` });
  for (const p of r.parts) {
    const detail = [p.label, p.evidence ? `"${p.evidence}"` : ''].filter(Boolean).join(': ');
    reasons.push({ sign: p.unknown ? '!' : p.percent >= 60 ? '+' : p.percent <= 35 ? '-' : '~',
      text: `${p.name}: ${Math.round(p.points)} of ${Math.round(p.weight)}${detail ? ` (${detail})` : ''}${p.unknown ? ', not stated in what was captured' : ''}` });
  }
  for (const a of r.adjustments) reasons.push({ sign: a.points > 0 ? '+' : '-', text: `${a.label || 'Adjustment'}: ${a.points > 0 ? '+' : ''}${a.points}` });
  for (const c of r.caps) reasons.push({ sign: '-', text: `Capped at ${c.max}: ${c.label}` });
  if (score !== r.raw) reasons.push({ sign: '~', text: `Rules add up to ${r.raw}; corrected to ${score} from ${cal.n} real scores by this GPT` });
  if (!blocked && upper > score + 5) reasons.push({ sign: '!', text: `Could reach ${upper} once the missing details are known` });
  return { score, verdict, reasons, gpt: { verdict: gptVerdict, rules: r.raw, upper, coverage: r.coverage, blocked, ...(asIs != null ? { asIs } : {}) } };
}

// Re-scores everything still waiting for a verdict, after the profile, the model or the correction changed.
// Every job still waiting is given the age it has now first: a job keeps getting older while it waits.
export function rescore(c, now = Date.now()) {
  for (const j of c.jobs || []) if (j.status === 'captured' || j.status === 'sent') { ageJob(c, j, now); j.screen = screenJob(j, c); }
}

// The same, cheaply, for a timer: jobs are only scored again when their age has changed. Returns
// true when a score or a verdict changed, which is when the list on screen needs drawing again.
export function ageWaiting(c, now = Date.now()) {
  let changed = false;
  for (const j of c.jobs || []) {
    if (j.status !== 'captured' && j.status !== 'sent') continue;
    const before = j.postedHours, note = j.ageNote;
    ageJob(c, j, now);
    if (j.postedHours === before && j.ageNote === note && j.screen) continue;
    const s = screenJob(j, c);
    if (!j.screen || s.score !== j.screen.score || s.verdict !== j.screen.verdict || s.gpt?.verdict !== j.screen.gpt?.verdict) changed = true;
    j.screen = s;
  }
  return changed;
}
