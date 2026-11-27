// Logic tests for the extension's pure modules. Run: node tools/test.mjs
import assert from 'node:assert/strict';
import { normalizeProfile, extractJson, classify } from '../extension/lib/profile.js';
import { prescreen, parsePosted, canonicalUrl, findDuplicate, yearsRequired } from '../extension/lib/score.js';
import { buildPlaybook, searchStats } from '../extension/lib/playbook.js';
import { intakePrompt, vetPrompt, refinePrompt, brainBrief, scoringPrompt, correctionPrompt } from '../extension/lib/prompts.js';
import { newClient } from '../extension/lib/store.js';
import { normalizeModel, exportModel, gptScore, screenJob, calibrate, salaryRange, signals } from '../extension/lib/gptmodel.js';
import { applyParts } from '../extension/lib/apply.js';
import { snapshot } from '../extension/lib/sync.js';
import { startSweep, sweepStep, sweepSummary, pace } from '../extension/lib/sweep.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok  ' + name); };

const reply = `Here is the profile you asked for:

\`\`\`json
{
  "client_name": "Dana Reyes",
  "seniority": "Senior",
  "years_experience": 8,
  "titles": { "core": ["Senior Product Manager", "Product Manager"], "adjacent": ["Product Owner"], "stretch": ["Group Product Manager"] },
  "locations": [{ "name": "Austin, TX", "mode": "hybrid", "priority": 1 }, "Dallas, TX"],
  "remote_ok": true,
  "needs_sponsorship": true,
  "skills": { "must": ["roadmap", "SQL", "A/B testing", "stakeholder management"] },
  "title_exclude": ["Intern", "Marketing"],
  "red_flag_phrases": ["active TS/SCI"],
  "companies": { "target": ["Atlassian"], "avoid": ["Initech"] },
  "market_intel": { "niche_boards": [{ "name": "Built In Austin", "url": "https://www.builtinaustin.com/jobs", "why": "local tech" }, { "name": "bad", "url": "javascript:alert(1)" }] },
  "linkedin_ai_prompts": ["Senior PM roles in Austin posted in the past 24 hours"],
  "vetting_rubric": ["Title within one level", ],
}
\`\`\`
Let me know if you want changes.`;

let profile;
await test('extractJson reads a fenced block with trailing commas', () => {
  const data = extractJson(reply);
  assert.equal(data.client_name, 'Dana Reyes');
  profile = normalizeProfile(classify(data).profile);
  assert.deepEqual(profile.titles.core, ['Senior Product Manager', 'Product Manager']);
  assert.equal(profile.locations[1].name, 'Dallas, TX');
  assert.equal(profile.market_intel.niche_boards[1].url, '', 'non-http urls are dropped');
  assert.equal(profile.country, 'United States');
});

await test('extractJson handles prose-wrapped arrays and smart quotes', () => {
  const v = extractJson('Sure! [ {“id”: “J1”, “verdict”: “apply”, "fit_score": 82} ] done');
  assert.equal(classify(v).vet[0].id, 'J1');
  assert.throws(() => extractJson('no json here'));
});

await test('classify separates brain commands', () => {
  const c = classify({ profile: { titles: { core: ['X'] } }, add_searches: [{ label: 'a', kind: 'boolean', text: 'x' }] });
  assert.ok(c.profile && c.searches.length === 1 && !c.vet);
});

await test('parsePosted', () => {
  assert.equal(parsePosted('3 hours ago'), 3);
  assert.equal(parsePosted('Reposted 2 days ago'), 48);
  assert.equal(parsePosted('Just posted'), 1);
  assert.equal(parsePosted('1 week ago'), 168);
  assert.equal(parsePosted(''), null);
  assert.equal(parsePosted('2026-11-26T12:00:00Z', Date.parse('2026-11-27T00:00:00Z')), 12);
});

await test('canonicalUrl and duplicates', () => {
  assert.equal(canonicalUrl('https://www.linkedin.com/jobs/search/?currentJobId=4123&keywords=pm'), 'https://www.linkedin.com/jobs/view/4123/');
  assert.equal(canonicalUrl('https://www.linkedin.com/jobs/view/senior-pm-at-acme-4123?trk=x'), 'https://www.linkedin.com/jobs/view/4123/');
  assert.equal(canonicalUrl('https://boards.greenhouse.io/acme/jobs/1?gh_src=abc#app'), 'https://boards.greenhouse.io/acme/jobs/1');
  const jobs = [{ id: 'a', url: 'https://x.com/1', title: 'Sr. Product Manager', company: 'Acme' }];
  assert.ok(findDuplicate({ id: 'b', url: 'https://y.com/9', title: 'Senior Product Manager', company: 'ACME' }, jobs));
  assert.ok(!findDuplicate({ id: 'b', url: 'https://y.com/9', title: 'Designer', company: 'Acme' }, jobs));
});

await test('prescreen ranks a strong match above a poor one', () => {
  const good = prescreen({ title: 'Sr. Product Manager, Growth', company: 'Atlassian', location: 'Austin, TX (Hybrid)', postedHours: 3, postedText: '3 hours ago',
    description: 'Own the roadmap. 5+ years experience. SQL and A/B testing required. Strong stakeholder management.' }, profile);
  assert.equal(good.verdict, 'vet');
  const junior = prescreen({ title: 'Product Marketing Intern', company: 'Foo', location: 'Boise, ID', postedHours: 200, postedText: '8 days ago', description: 'Help the team.' }, profile);
  assert.equal(junior.verdict, 'skip');
  const avoid = prescreen({ title: 'Senior Product Manager', company: 'Initech', location: 'Austin, TX' }, profile);
  assert.equal(avoid.score, 0);
  const noVisa = prescreen({ title: 'Senior Product Manager', company: 'Bar', location: 'Remote', postedHours: 2,
    description: 'roadmap SQL. We are unable to provide sponsorship for this role. 12+ years of experience.' }, profile);
  assert.ok(noVisa.reasons.some((r) => /sponsorship/.test(r.text)));
  assert.ok(noVisa.reasons.some((r) => /12\+ years/.test(r.text)));
  assert.ok(noVisa.score < good.score);
});

const client = newClient('Dana Reyes');
client.profile = profile;

await test('playbook builds valid, uniquely-identified searches', () => {
  const pb = buildPlaybook(client);
  assert.ok(pb.length >= 12, 'expected a full playbook, got ' + pb.length);
  assert.equal(new Set(pb.map((s) => s.id)).size, pb.length, 'ids must be unique');
  for (const s of pb) {
    if (s.url) new URL(s.url);
    if (s.kind === 'copy') assert.ok(s.text);
  }
  const li = new URL(pb.find((s) => s.group === 'li').url);
  assert.equal(li.searchParams.get('f_TPR'), 'r86400');
  assert.equal(li.searchParams.get('f_WT'), '3');
  assert.match(li.searchParams.get('keywords'), /"Senior Product Manager" OR "Product Manager"\) NOT \("Intern" OR "Marketing"\)/);
  assert.ok(pb.some((s) => s.group === 'ats' && /tbs=qdr%3Ad/.test(s.url)));
  assert.ok(pb.some((s) => s.label === 'Built In Austin'));
  assert.ok(!pb.some((s) => s.label === 'bad'));
  assert.deepEqual(buildPlaybook(client).map((s) => s.id), pb.map((s) => s.id), 'ids are stable');
});

await test('prompts and stats', () => {
  const pb = buildPlaybook(client);
  client.jobs.push({ id: 'j1', jid: 'J1', title: 'Senior Product Manager', company: 'Acme', location: 'Austin, TX', url: 'https://x.com/1', postedText: '2 hours ago',
    description: 'desc', capturedAt: Date.now(), status: 'approved', searchId: pb[0].id, vet: { reason: 'great fit' } });
  client.runs['2026-11-27'] = { [pb[0].id]: 2 };
  const stats = searchStats(client, '2026-11-27');
  assert.deepEqual(stats[pb[0].id], { runsToday: 2, captured: 1, approved: 1 });
  assert.match(intakePrompt(client), /"linkedin_ai_prompts"/);
  assert.match(vetPrompt(client, client.jobs), /### J1/);
  assert.match(refinePrompt(client, pb, stats), /1 captured, 1 approved/);
  assert.match(brainBrief(client, pb, stats, { approved: 1, pending: 0, captured: 1, rejected: 0 }), /Approved: 1 of 10/);
});

// ---------- the client's GPT written down as rules ----------
// A deliberately untidy answer: percent signs, shares instead of percentages, a map instead
// of a list, a test the tool does not know, a level and a blocker that nothing can detect.
const modelReply = `Here are my rules.
\`\`\`json
{ "scoring_model": {
  "thresholds": { "apply": "75", "maybe": 60 },
  "factors": [
    { "name": "Role and title fit", "weight": "30%", "looks_at": "title", "default_percent": 10, "levels": [
      { "label": "exact target role", "percent": 100, "when": "core_title" },
      { "label": "same work, other name", "percent": "70%", "when": "adjacent_title" },
      { "label": "one level up", "percent": 50, "when": "stretch_title" },
      { "label": "wrong function", "percent": 0, "match": ["Sales", "Recruiter", "Marketing"] } ] },
    { "name": "Industry", "weight": 20, "looks_at": "any", "default_percent": 0.4, "levels": { "B2B SaaS": 1, "fintech": 0.7, "agency": 0 } },
    { "name": "Must-have requirements", "weight": 25, "type": "count", "looks_at": "description", "full_marks_at": 0.5, "match": "roadmap, SQL, A/B testing, stakeholder management" },
    { "name": "Location", "weight": 10, "looks_at": "location", "default": 20, "levels": [
      { "label": "target city or remote", "percent": 100, "when": "in_target_location" },
      { "label": "elsewhere", "percent": 0, "when": "outside_target_locations" } ] },
    { "name": "Freshness", "weight": 10, "default_percent": 50, "levels": [
      { "label": "last 24 hours", "percent": 100, "when": "posted within 24 hours" },
      { "label": "older than 3 days", "percent": 20, "when": "posted_over_hours:72" },
      { "label": "odd", "percent": 60, "when": "moon_is_full" } ] },
    { "name": "Vibes", "weight": 5, "levels": [ { "label": "feels right", "percent": 100 } ] }
  ],
  "hard_blockers": [ { "label": "employer will not sponsor", "when": "sponsorship_refused" }, "Culture mismatch", { "label": "clearance", "match": ["TS/SCI", "security clearance"] } ],
  "caps": [ { "label": "asks for 12+ years", "max_score": 45, "when": "years_required_over:11" } ],
  "adjustments": [ { "label": "target company", "points": 5, "when": "target_company" }, { "label": "crowded", "penalty": 5, "when": "applicants_over:200" } ],
  "notes": "I weigh the role first."
} }
\`\`\``;

const longJd = 'We are a B2B SaaS company. You will own the roadmap for our growth product, working with engineering and design. '
  + 'Requirements: 5+ years of experience in product management, strong SQL, A/B testing and stakeholder management. '
  + 'You will run discovery, write specs and report on outcomes every quarter to the leadership team.';
const goodJob = { title: 'Sr. Product Manager, Growth', company: 'Atlassian', location: 'Austin, TX (Hybrid)', postedHours: 3, postedText: '3 hours ago', description: longJd };

let model;
await test('normalizeModel reads an untidy scoring model', () => {
  const parts = classify(extractJson(modelReply));
  assert.ok(parts.model && !parts.profile && !parts.vet);
  model = normalizeModel(parts.model);
  assert.deepEqual(model.thresholds, { apply: 75, maybe: 60 });
  assert.deepEqual(model.factors.map((f) => f.name), ['Role and title fit', 'Industry', 'Must-have requirements', 'Location', 'Freshness'], 'a factor nothing can detect is left out');
  assert.ok(Math.abs(model.factors.reduce((p, f) => p + f.weight, 0) - 100) < 0.5, 'weights are rescaled to 100');
  const industry = model.factors[1];
  assert.deepEqual(industry.levels.map((l) => [l.match[0], l.percent]), [['b2b saas', 100], ['fintech', 70], ['agency', 0]]);
  assert.equal(industry.def, 40);
  assert.deepEqual([model.factors[2].type, model.factors[2].fullAt, model.factors[2].phrases.length], ['count', 50, 4]);
  assert.deepEqual(model.factors[4].levels[0].tests, [{ name: 'posted_within_hours', arg: 24 }]);
  assert.equal(model.factors[4].levels.length, 2, 'the level with an unknown test is dropped');
  assert.equal(model.blockers.length, 2);
  assert.deepEqual(model.manual, ['Culture mismatch']);
  assert.deepEqual(model.adjustments.map((a) => a.points), [5, -5]);
  assert.ok(model.warnings.some((w) => /moon_is_full/.test(w)) && model.warnings.some((w) => /Vibes/.test(w)) && model.warnings.some((w) => /Culture mismatch/.test(w)));
  assert.deepEqual(normalizeModel(exportModel(model)).factors, model.factors, 'the model survives being written out and read back');
  assert.throws(() => normalizeModel({ factors: [] }), /no usable factors/);
});

await test('facts are read from the posting', () => {
  assert.deepEqual(salaryRange('Salary: £30,000 - £35,000 per annum plus car'), { min: 30000, max: 35000 });
  assert.deepEqual(salaryRange('£30-35k DOE'), { min: 30000, max: 35000 });
  assert.deepEqual(salaryRange('Pay rate £18.50 per hour'), { min: 37000, max: 37000 });
  assert.deepEqual(salaryRange('$120K/yr - $150K/yr'), { min: 120000, max: 150000 });
  assert.equal(salaryRange('Deliver projects worth £50m with a £500 welcome bonus'), null);
  assert.equal(yearsRequired('Minimum 5 years of experience, ideally 3-4 years in SaaS experience'), 5);
  assert.equal(yearsRequired('You must be 18 years of age. A 2 year fixed term contract.'), null);
  const s = signals({ title: 'Product Manager', location: 'Remote', description: longJd + ' We are unable to provide visa sponsorship for this role.' }, profile);
  assert.deepEqual([s.sponsorship, s.mode, s.title, s.years, s.inLocation], ['refused', 'remote', 'core', 5, true]);
  assert.equal(signals({ title: 'Product Manager', description: longJd + ' Skilled Worker visa sponsorship is available.' }, profile).sponsorship, 'offered');
  assert.equal(signals({ title: 'Product Manager', description: '' }, profile).sponsorship, null, 'no description means unknown, not "not mentioned"');
});

const gptClient = newClient('Dana Reyes');
gptClient.profile = profile;

await test('gptScore predicts from the rules and knows what it does not know', () => {
  const good = gptScore(goodJob, model, profile);
  assert.equal(good.raw, 100);
  assert.equal(good.coverage, 100);
  assert.ok(good.parts.every((p) => !p.unknown) && good.adjustments[0].label === 'target company');

  // Only the result card: the description-based factors are open, so the ceiling stays high.
  const card = gptScore({ title: 'Senior Product Manager', company: 'Acme', location: 'Austin, TX', postedHours: 5, description: '' }, model, profile);
  assert.ok(card.raw >= 70 && card.raw < 80, 'defaults are used for what is unknown: ' + card.raw);
  assert.equal(card.best, 100);
  assert.ok(card.parts.find((p) => p.name === 'Industry').unknown);

  const intern = gptScore({ title: 'Product Marketing Intern', company: 'Foo', location: 'Boise, ID', postedHours: 200, description: 'Help the team.' }, model, profile);
  assert.ok(intern.best < 55, 'a wrong title and place cap the ceiling: ' + intern.best);

  const blocked = gptScore({ ...goodJob, description: longJd + ' We are unable to provide sponsorship. 12+ years of experience required.' }, model, profile);
  assert.deepEqual(blocked.blocked, ['employer will not sponsor']);
  assert.ok(blocked.raw <= 20 && blocked.caps.length === 1);
  assert.deepEqual(gptScore({ ...goodJob, company: 'Initech' }, model, profile).blocked, ['company is on the avoid list']);
});

await test('screenJob turns the prediction into a queue decision', () => {
  assert.equal(screenJob(goodJob, gptClient).gpt, undefined, 'without a scoring model the general checklist is used');
  gptClient.model = model;
  const good = screenJob(goodJob, gptClient);
  assert.deepEqual([good.score, good.verdict, good.gpt.verdict], [100, 'vet', 'apply']);
  assert.ok(good.reasons.some((r) => /Industry: \d+ of \d+ \(B2B SaaS/.test(r.text)));
  const card = screenJob({ title: 'Senior Product Manager', company: 'Acme', location: 'Austin, TX', postedHours: 5, description: '' }, gptClient);
  assert.equal(card.verdict, 'vet', 'a promising card is kept while its description is unknown');
  assert.equal(screenJob({ title: 'Product Marketing Intern', company: 'Foo', location: 'Boise, ID', postedHours: 200, description: 'Help the team.' }, gptClient).verdict, 'skip');
  assert.equal(screenJob({ ...goodJob, description: longJd + ' No visa sponsorship.' }, gptClient).verdict, 'skip');
});

await test('real GPT verdicts correct the prediction; brain verdicts do not', () => {
  // Jobs of varying strength. This GPT turns out to score 12 points lower than its own rules say.
  const variants = [
    ['Senior Product Manager', 'Austin, TX', longJd], ['Product Owner', 'Dallas, TX', longJd], ['Group Product Manager', 'Austin, TX', longJd],
    ['Senior Product Manager', 'Boise, ID', longJd.replace('B2B SaaS', 'fintech')], ['Product Owner', 'Boise, ID', longJd.replace(/SQL|A\/B testing/g, 'tools')],
    ['Product Manager', 'Remote', longJd.replace('B2B SaaS', 'agency')], ['Program Lead', 'Austin, TX', longJd], ['Product Manager', 'Dallas, TX', longJd.replace('roadmap', 'plan')],
  ];
  variants.forEach(([title, location, description], i) => {
    const j = { id: 'v' + i, jid: 'V' + i, title, company: 'Co' + i, location, postedHours: 4 + i * 20, postedText: '', description, url: 'https://x.com/v' + i, capturedAt: Date.now(), status: 'captured' };
    j.screen = screenJob(j, gptClient);
    gptClient.jobs.push(j);
  });
  const rules = Object.fromEntries(gptClient.jobs.map((j) => [j.jid, j.screen.gpt.rules]));
  assert.ok(new Set(Object.values(rules)).size >= 5, 'the test jobs should spread across the scale');

  // The brain's verdicts are recorded but never used to tune the GPT prediction.
  applyParts(gptClient, { vet: gptClient.jobs.slice(0, 4).map((j) => ({ id: j.jid, verdict: 'apply', fit_score: 5 })) }, 'brain');
  assert.equal(gptClient.calib, undefined);
  gptClient.jobs.forEach((j) => { j.status = 'captured'; delete j.vet; });

  const waiting = { id: 'w', jid: 'W1', title: 'Senior Product Manager', company: 'Later', location: 'Austin, TX', postedHours: 2, description: longJd.replace('B2B SaaS', 'fintech'), url: 'https://x.com/w', capturedAt: Date.now(), status: 'captured' };
  waiting.screen = screenJob(waiting, gptClient);
  gptClient.jobs.push(waiting);
  const before = waiting.screen.score;

  const reply = gptClient.jobs.filter((j) => j.jid !== 'W1').map((j) => ({ id: j.jid, verdict: rules[j.jid] - 12 >= 75 ? 'apply' : 'skip', fit_score: Math.max(1, rules[j.jid] - 12),
    factor_scores: { 'Role and title fit': 3, Industry: '10 of 20' } }));
  const done = applyParts(gptClient, { vet: reply });
  assert.match(done.join(' '), /8 of 8 verdicts applied.*off by/);
  const cal = gptClient.calib;
  assert.equal(cal.n, 8);
  assert.ok(cal.b < 0 && cal.mae < cal.maeRaw, `the correction should pull scores down: ${JSON.stringify(cal)}`);
  assert.ok(waiting.screen.score < before, 'jobs still waiting are re-scored with the correction');
  assert.ok(cal.drift.some((d) => d.name === 'Role and title fit' && d.bias < 0), 'a factor the GPT scores far lower is flagged');
  assert.equal(gptClient.jobs[0].vet.by, 'gpt');
  assert.equal(gptClient.jobs[0].vet.factors.Industry, 10);
  assert.ok(gptClient.jobs[0].vet.predicted >= 0);

  // More evidence means a stronger correction.
  const few = calibrate([60, 70, 80].map((raw) => ({ raw, actual: raw - 12, verdict: 'skip' })), model.thresholds);
  const many = calibrate(Array.from({ length: 30 }, (_, i) => ({ raw: 40 + i * 2, actual: 28 + i * 2, verdict: 'skip' })), model.thresholds);
  assert.ok(many.b < few.b && many.mae < few.mae && many.mae < 2);
  assert.equal(calibrate([], model.thresholds).a, 1);
});

await test('scoring prompts and the connector snapshot', () => {
  const ask = scoringPrompt(gptClient);
  assert.match(ask, /posted_within_hours:N/);
  assert.match(ask, /core titles: Senior Product Manager; Product Manager/);
  assert.match(ask, /ROLES YOU HAVE ALREADY SCORED/);
  // The example in the prompt parses, and its filler text can never become a rule if a GPT copies it.
  const example = normalizeModel(extractJson(ask.slice(ask.lastIndexOf('```json'))));
  assert.ok(example.factors.length >= 2 && example.blockers.length === 1);
  assert.doesNotMatch(JSON.stringify(example.factors) + JSON.stringify(example.blockers) + JSON.stringify(example.caps), /exact phrases|another spelling|words that name it/);
  const fix = correctionPrompt(gptClient);
  assert.match(fix, /YOUR CURRENT RULES/);
  assert.match(fix, /You scored it \d+ \((apply|skip)\)\. Your written rules give \d+\./);
  assert.match(fix, /Role and title fit: across 8 roles you gave [\d.]+ points less/);
  assert.match(vetPrompt(gptClient, [gptClient.jobs.at(-1)]), /"factor_scores": \{ "Role and title fit": 0, "Industry": 0/);
  assert.doesNotMatch(vetPrompt(client, client.jobs), /factor_scores/);
  const snap = snapshot({ clients: [gptClient] })[0];
  assert.equal(snap.scoring_model.factors.length, 5);
  assert.equal(snap.scoring_accuracy.real_gpt_scores_checked, 8);
  assert.equal(snap.jobs.at(-1).prescreen.predicted_gpt_verdict, gptClient.jobs.at(-1).screen.gpt.verdict);
  assert.equal(snapshot({ clients: [client] })[0].scoring_model, null);
});

// ---------- the sweep, with Chrome and LinkedIn faked ----------
await test('sweep reads every search first, then opens the strongest roles', async () => {
  pace.scale = 0;
  const sweeper = newClient('Dana Reyes');
  sweeper.profile = profile;
  sweeper.model = model;
  const card = (id, title, company, location = 'Austin, TX') => ({ id: String(id), title, company, location, postedText: '2 hours ago' });
  const pages = [
    [card(900, 'Product Marketing Intern', 'Foo'), ...Array.from({ length: 30 }, (_, i) => card(100 + i, 'Product Owner', 'Own' + i, 'Dallas, TX'))],
    [...Array.from({ length: 30 }, (_, i) => card(200 + i, 'Senior Product Manager', 'Core' + i)), card(100, 'Product Owner', 'Own0', 'Dallas, TX')],
    [card(300, 'Group Product Manager', 'Stretch')],
  ];
  let page = -1, tabsClosed = 0;
  const visited = [];
  const listeners = new Set();
  globalThis.chrome = {
    tabs: {
      create: async () => ({ id: 7 }), get: async () => ({ id: 7 }), remove: async () => { tabsClosed++; },
      update: async (id, info) => { visited.push(info.url); if (/jobs\/search/.test(info.url)) page++; queueMicrotask(() => [...listeners].forEach((l) => l(7, { status: 'complete' }))); },
      onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
    },
    // The third result page never settles, as a frozen background tab would: the script injected into it never returns.
    scripting: { executeScript: ({ func }) => (page === 2 ? new Promise(() => {})
      : Promise.resolve([{ result: func.name === 'extractCards' ? { cards: pages[page], signedOut: false, place: 'United States' } : null }])) },
  };
  pace.tabMs = 40;
  // Jobs already in the list, as on a real day: one vetted earlier, then two that were queued
  // without a description. One posting has since been taken down, the other can still be read.
  // (The repair pass once silently did nothing unless the job to repair happened to be first.)
  const old = (id, title, company, extra) => ({ id, jid: id.toUpperCase(), title, company, location: 'Dallas, TX', postedText: '', description: '', capturedAt: Date.now(),
    status: 'captured', screen: { score: 50, verdict: 'borderline', reasons: [] }, ...extra });
  const vetted = old('old0', 'Designer', 'Past Co', { url: 'https://example.com/0', description: 'x'.repeat(400), status: 'rejected' });
  const gone = old('old1', 'Product Owner', 'Gone Ltd', { url: 'https://www.linkedin.com/jobs/view/777/', status: 'maybe' });
  const fixable = old('old2', 'Senior Product Manager', 'Fixable Ltd', { url: 'https://www.linkedin.com/jobs/view/778/' });
  sweeper.jobs.push(vetted, gone, fixable);
  sweeper.seq = 4;
  // LinkedIn's public endpoint, as measured: it refuses requests that overlap or come in a burst.
  // Here it refuses the first request for every id ending in 5, and any request that overlaps another.
  const asked = {};
  let inFlight = 0, overlapped = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const id = String(u).split('/').pop();
    asked[id] = (asked[id] || 0) + 1;
    if (++inFlight > 1) overlapped = true;
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    if (id === '777') return { ok: true, status: 200, text: async () => '<p>No longer accepting applications</p>' };
    if (id.endsWith('5') && asked[id] === 1) return { ok: false, status: 429, text: async () => '' };
    return { ok: true, status: 200, text: async () => `<div class="show-more-less-html__markup">${longJd} ${longJd}</div>` };
  };
  // What the caller is told to write to storage, and when.
  const saves = [];
  const hooks = { save: async () => { saves.push({ searchesLeft: sweeper.sweep.queue.length, tab: sweeper.sweep.tabId, repairsLeft: sweeper.sweep.repair.length }); } };
  try {
    assert.equal(startSweep(sweeper).searchesTotal, 3);
    assert.deepEqual(sweeper.sweep.repair, ['old1', 'old2']);
    // Someone else has taken over (a side panel opened): the step does nothing at all.
    await sweepStep(sweeper, 5000, { stop: async () => true });
    assert.deepEqual([sweeper.sweep.repair.length, sweeper.sweep.queue.length, saves.length, visited.length], [2, 3, 0, 0]);
    for (let i = 0; i < 20 && sweeper.sweep.status === 'running'; i++) await sweepStep(sweeper, 5000, hooks);
  } finally { globalThis.fetch = realFetch; delete globalThis.chrome; pace.scale = 1; pace.tabMs = 25000; }
  const sw = sweeper.sweep;
  const found = sweeper.jobs.filter((j) => j.source === 'sweep');
  assert.equal(sw.status, 'done', sw.note);
  assert.equal(sw.seen, 62, 'the two result pages that loaded are read in full');
  assert.equal(sw.opened, 40, 'one sweep reads 40 job descriptions at most');
  assert.equal(found.length, 40);
  const titles = found.map((j) => j.title);
  assert.ok(titles.slice(0, 30).every((t) => t === 'Senior Product Manager'), 'core titles from the second search are opened before weaker ones from the first');
  assert.ok(!titles.includes('Product Marketing Intern'));
  assert.equal(sw.skipped, 62 - 40);
  // A result page that never settles is given up on after a time limit instead of hanging the sweep.
  assert.equal(sw.unread, 1);
  assert.match(sw.note, /1 of 3 LinkedIn search pages could not be read/);
  // Progress is written down before each slow page read: the search is already off the list and the tab is on record.
  assert.deepEqual(saves.slice(0, 3), [{ searchesLeft: 2, tab: 7, repairsLeft: 0 }, { searchesLeft: 1, tab: 7, repairsLeft: 0 }, { searchesLeft: 0, tab: 7, repairsLeft: 0 }]);
  // The tab is used for the three result pages only, never for a job page, and is closed once.
  assert.equal(visited.length, 3);
  assert.ok(visited.every((u) => /linkedin\.com\/jobs\/search/.test(u)));
  assert.deepEqual([tabsClosed, sw.tabId], [1, null]);
  // Descriptions: one request at a time, and a refused request is retried instead of lost.
  assert.equal(overlapped, false, 'public copies must never be requested at the same time');
  assert.equal(sw.refused, 4);
  assert.ok(sw.gap > 900, 'after a refusal the rest of the sweep leaves a longer gap');
  assert.ok(found.every((j) => j.description.length > 300 && j.screen.gpt), 'every role still gets its description, including the four that were refused once');
  // Repairs: the readable posting gets its description and a fresh score; the one that is gone
  // is tried once, counted, and dropped from repairs after a second miss.
  assert.ok(fixable.description.length > 300 && fixable.screen.gpt, 'a queued role without a description is repaired');
  assert.deepEqual([gone.description, gone.repairTries, sw.repairTried, sw.repaired], ['', 1, 2, 1]);
  assert.equal(vetted.description.length, 400);
  const summary = sweepSummary(sweeper);
  assert.deepEqual([summary.requests_linkedin_refused, summary.descriptions_repair_attempted, summary.descriptions_repaired, summary.job_pages_read], [4, 2, 1, 40]);
  assert.equal(summary.search_pages_unread, 1);
  assert.deepEqual(startSweep(sweeper).repair, ['old1'], 'a second sweep tries the missing posting once more');
  gone.repairTries = 2;
  assert.deepEqual(startSweep(sweeper).repair, []);
  // Nothing can stay "running" for ever: a sweep left unfinished for 20 minutes is closed.
  sweeper.sweep.startedAt = Date.now() - 21 * 60000;
  await sweepStep(sweeper, 1000);
  assert.equal(sweeper.sweep.status, 'done');
  assert.match(sweeper.sweep.note, /20 minutes/);
});

console.log(`\n${n} test groups passed`);
