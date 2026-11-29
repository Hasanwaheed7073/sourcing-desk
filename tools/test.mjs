// Logic tests for the extension's pure modules. Run: node tools/test.mjs
import assert from 'node:assert/strict';
import { normalizeProfile, extractJson, classify, readReply } from '../extension/lib/profile.js';
import { prescreen, parsePosted, canonicalUrl, findDuplicate, yearsRequired, titleTier, placeHit, namesSkill, norm } from '../extension/lib/score.js';
import { buildPlaybook, searchStats } from '../extension/lib/playbook.js';
import { intakePrompt, vetPrompt, refinePrompt, brainBrief, scoringPrompt, correctionPrompt } from '../extension/lib/prompts.js';
import { newClient } from '../extension/lib/store.js';
import { normalizeModel, exportModel, gptScore, screenJob, calibrate, salaryRange, signals, modelAsk, drifting, overfit, learn, refresh, ruleUse, ENGINE_REV, ageWaiting } from '../extension/lib/gptmodel.js';
import { vacancyKey, advertisedSince, remember, recall, trueAge, isOld, pruneMemory } from '../extension/lib/vacancy.js';
import { applyParts } from '../extension/lib/apply.js';
import { snapshot } from '../extension/lib/sync.js';
import { startSweep, sweepStep, sweepSummary, sweepSearches, sweepTitleGroups, pace, noteListingIds, listingAgeDays, applyListingAge } from '../extension/lib/sweep.js';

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
  assert.deepEqual([blocked.raw, blocked.best, blocked.caps.length], [45, 45, 1], 'a blocker decides the verdict, not the number: the cap still gives 45');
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
  // Role by role, where the predictions miss: this is how accuracy is checked from outside the browser.
  const worst = snap.scoring_accuracy.roles[0];
  assert.equal(snap.scoring_accuracy.roles.length, 8);
  assert.ok(worst.id && Number.isFinite(worst.gpt) && Number.isFinite(worst.rules) && Number.isFinite(worst.predicted) && worst.factors.length === 5);
  assert.match(worst.factors[0], /^Role and title fit: \d+\/\d+ \(/);
  assert.match(snap.scoring_accuracy.correction, /^predicted = [\d.]+ x rules [-+] [\d.]+$/);
  assert.equal(snap.jobs.at(-1).prescreen.predicted_gpt_verdict, gptClient.jobs.at(-1).screen.gpt.verdict);
  assert.equal(snapshot({ clients: [client] })[0].scoring_model, null);
  assert.deepEqual([snap.jobs[0].applicants, snap.jobs[0].linkedin_labels], ['', '']);
});

// ---------- what one client's real vetting history showed (2026-11-28) ----------
// The profile is the shape a real client GPT returned: titles as employers write them, but
// skills written the way a résumé puts them, which never appear word for word in a posting.
const civil = normalizeProfile({
  country: 'United Kingdom', remote_ok: false,
  titles: { core: ['Graduate Site Engineer', 'Site Engineer', 'Assistant Project Manager', 'Assistant Quantity Surveyor'],
    adjacent: ['Project Engineer', 'Project Coordinator'], stretch: ['Assistant Site Manager', 'Section Engineer'] },
  locations: ['Woking, Surrey', 'London, United Kingdom', 'Manchester, Greater Manchester', 'Bristol, United Kingdom'],
  skills: { must: ['Site Supervision and Construction Delivery', 'Setting Out and Site Surveys', 'Construction Drawings and Specifications',
    'Subcontractor and Workforce Coordination', 'Programme Monitoring and Progress Reporting', 'Health and Safety Compliance',
    'CDM Regulations, COSHH and RAMS', 'Quality Assurance and Concrete Testing', 'Bill of Quantities and Cost Estimation'] },
});
const siteJd = 'We are a main contractor delivering residential schemes. As Site Engineer you will be responsible for setting out, managing subcontractors and '
  + 'reviewing RAMS. You will check construction drawings, keep health and safety standards on site and carry out quality assurance of concrete works. '
  + 'A degree in civil engineering and a CSCS card are required. You will report progress to the project manager every week.';
const plantJd = 'Our chilled food factory needs a Site Services Engineer. You will carry out planned maintenance on refrigeration, HVAC and compressed air plant, '
  + 'with fault finding on mechanical and electrical systems. You will follow health and safety procedures and keep the utilities running across three shifts. '
  + 'Experience in an industrial maintenance role in food manufacturing is essential for this position.';

await test('titles: the words of a target title scattered through another title count one list lower', () => {
  const t = (title) => titleTier(title, civil.titles);
  assert.deepEqual(t('Graduate Site Engineer - UK Wide'), { tier: 'core', title: 'Graduate Site Engineer', exact: true });
  assert.deepEqual(t('Site Engineer (13572)'), { tier: 'core', title: 'Site Engineer', exact: true });
  assert.deepEqual(t('Site Services Engineer'), { tier: 'adjacent', title: 'Site Engineer', exact: false }, 'a different job, though every word of "Site Engineer" is there');
  assert.deepEqual(t('Civils Project Engineer'), { tier: 'adjacent', title: 'Project Engineer', exact: true });
  assert.deepEqual(t('Project Delivery Engineer'), { tier: 'stretch', title: 'Project Engineer', exact: false });
  assert.equal(t('Section and Structures Engineer').tier, 'none', 'a scattered stretch title is not a match at all');
  assert.equal(t('Quantity Surveyor').tier, 'none');
  assert.equal(signals({ title: 'Site Services Engineer' }, civil).title, 'adjacent', 'the scoring rules see the same thing');
});

await test('places: the county or region after a town counts, the country does not', () => {
  const where = (loc) => placeHit(loc, civil.locations, civil.country);
  assert.deepEqual(where('Greater London (On-site)'), { name: 'London, United Kingdom', exact: true });
  assert.deepEqual(where('Surrey (On-site)'), { name: 'Woking, Surrey', exact: false });
  assert.equal(where('Carlisle'), null);
  assert.equal(where('Leeds, United Kingdom'), null, 'sharing the country is not being in the area');
  assert.equal(placeHit('Houston, TX', [{ name: 'Austin, TX' }], 'United States'), null, 'a two-letter state code is not an area');
  assert.equal(signals({ title: 'Site Engineer', location: 'Surrey (On-site)' }, civil).inLocation, true);
  assert.equal(signals({ title: 'Site Engineer', location: 'Carlisle' }, civil).inLocation, false);
});

await test('skills written as on a résumé are still found in a posting', () => {
  const found = (jd) => civil.skills.must.filter((s) => namesSkill(norm(jd).split(' '), s));
  assert.deepEqual(found(siteJd), ['Site Supervision and Construction Delivery', 'Setting Out and Site Surveys', 'Construction Drawings and Specifications',
    'Health and Safety Compliance', 'CDM Regulations, COSHH and RAMS', 'Quality Assurance and Concrete Testing']);
  assert.deepEqual(found(plantJd), ['Health and Safety Compliance'], 'a factory maintenance role shares one skill with a construction client, not six');
  const words = norm('Experience of cost estimating, site surveying and SQL. Excellent communicator.').split(' ');
  assert.ok(namesSkill(words, 'Cost Estimation') && namesSkill(words, 'Site Surveys') && namesSkill(words, 'SQL'), 'word endings do not matter');
  assert.ok(namesSkill(words, 'Estimation of Site Costs'), 'nor does the order, when most of the words are there');
  assert.ok(!namesSkill(words, 'Excel') && !namesSkill(words, 'Programme Management') && !namesSkill(words, 'Site Supervision and Construction Delivery'), 'one shared word is not enough');
});

await test('the checklist ranks the way real vetting went', () => {
  const job = (title, location, description = '') => prescreen({ title, company: 'Co', location, postedHours: 3, postedText: '3 hours ago', description }, civil);
  const real = job('Site Engineer', 'London', siteJd);
  const plant = job('Site Services Engineer', 'London', plantJd);
  assert.equal(real.score, 100);
  assert.ok(plant.score <= real.score - 25, `the look-alike title with the wrong work ranks well below: ${plant.score}`);
  assert.ok(plant.reasons.some((r) => /not together/.test(r.text)) && plant.reasons.some((r) => /only 1\/9 must-have/.test(r.text)));
  // An unlisted title was never approved in 35 tries, a core title outside the listed towns 3 times in 26.
  const unlisted = job('Quantity Surveyor', 'London');
  const farCore = job('Site Engineer', 'Carlisle');
  assert.deepEqual([unlisted.score, unlisted.verdict], [40, 'borderline'], 'kept, but behind every listed title');
  assert.ok(farCore.score > unlisted.score && farCore.verdict === 'vet', `core title elsewhere: ${farCore.score}`);
  assert.equal(job('Quantity Surveyor', 'London', plantJd).verdict, 'skip', 'an unlisted title has to earn its slot through the description');
  assert.equal(job('Site Engineer', 'Surrey (On-site)').score, 87, 'the same county as a target town is close, not outside');
});

await test('applicant counts and LinkedIn labels reach the scoring rules', () => {
  const rules = normalizeModel({ scoring_model: { thresholds: { apply: 70, maybe: 50 }, factors: [
    { name: 'Sector', weight: 50, looks_at: 'details', default_percent: 40, levels: [
      { label: 'construction', percent: 100, match: ['construction', 'civil engineering'] },
      { label: 'factory', percent: 0, match: ['food and beverage manufacturing'] } ] },
    { name: 'Contract type', weight: 50, default_percent: 50, levels: [
      { label: 'permanent', percent: 100, when: 'permanent_role' }, { label: 'contract', percent: 0, when: 'is contract' } ] } ],
    caps: [{ label: 'crowded', max_score: 40, when: 'applicants_over:200' }] } });
  assert.deepEqual(rules.warnings, []);
  const base = { title: 'Site Engineer', company: 'Co', location: 'London', description: siteJd };
  const score = (extra) => gptScore({ ...base, ...extra }, rules, civil);
  assert.equal(score({ details: 'Seniority level: Entry level; Employment type: Full-time; Industries: Civil Engineering' }).raw, 100);
  assert.equal(score({ details: 'Employment type: Contract; Industries: Food and Beverage Manufacturing' }).raw, 0);
  assert.equal(score({ details: 'Industries: Construction', description: siteJd + ' This is a 6 month contract paid at a day rate.' }).raw, 50);
  assert.equal(signals({ ...base, description: siteJd + ' You will prepare interim valuations.' }, civil).contract, false, 'surveying vocabulary is not a contract role');
  // A search result only: nothing is known yet, so the defaults are used and the ceiling stays open.
  const card = score({ description: '' });
  assert.deepEqual([card.raw, card.best], [45, 100]);
  assert.equal(score({ details: 'Industries: Construction', applicants: 'Over 200 applicants' }).raw, 40, '"over 200" is more than 200');
  assert.equal(score({ details: 'Industries: Construction', applicants: 'Be among the first 25 applicants' }).raw, 100);
  assert.equal(signals({ ...base, applicants: '200 applicants' }, civil).applicants, 200);
});

// ---------- replies as a GPT really sends them ----------
const row = (id, verdict, fit) => ({ id, verdict, fit_score: fit, interview_odds: 'low', reason: 'r', resume_angle: 'a', risks: '' });
const rulesObject = extractJson(modelReply).scoring_model;

await test('readReply takes verdicts and scoring rules from one reply, however it is laid out', () => {
  const both = { results: [row('J1', 'skip', 40), row('J2', 'apply', 80)], scoring_model: rulesObject };
  const one = readReply('Here you go.\n```json\n' + JSON.stringify(both, null, 2) + '\n```\nAnything else?');
  assert.deepEqual([one.vet.length, one.model.factors.length, one.profile, one.searches], [2, 6, null, null]);

  // Two code blocks, with a footnote marker in the prose that is itself valid JSON.
  const two = readReply('Verdicts [1]:\n```json\n' + JSON.stringify(both.results) + '\n```\nAnd my rules:\n```json\n' + JSON.stringify({ scoring_model: rulesObject }) + '\n```');
  assert.deepEqual([two.vet.map((r) => r.id), !!two.model], [['J1', 'J2'], true]);

  // Comments inside the JSON, which JSON does not allow and GPTs write anyway.
  const noted = readReply('```json\n{\n  // my verdicts\n  "results": [ { "id": "J1", "verdict": "skip", "reason": "see https://example.com/a" } ], /* rules next */\n  "scoring_model": ' + JSON.stringify(rulesObject) + '\n}\n```');
  assert.deepEqual([noted.vet[0].reason, !!noted.model], ['see https://example.com/a', true]);

  // Cut off inside the rules: the verdicts are kept, half a model is never saved, and a stray
  // object with "titles" in it is never taken for the client's search profile.
  const cut = '```json\n{ "results": ' + JSON.stringify(both.results) + ', "scoring_model": { "thresholds": { "apply": 75 }, "factors": [ { "name": "Role", "weight": 30, "levels": [ { "label": "x", "percent": 100, "titles": ["site engineer"], "locations": ["London"] }, { "label": "y", "perc';
  assert.deepEqual(readReply(cut), { profile: null, vet: both.results, searches: null, model: null });
  // Cut off inside the verdicts: the complete ones are kept.
  assert.deepEqual(readReply('[ ' + JSON.stringify(row('J1', 'maybe', 55)) + ', { "id": "J2", "verd').vet.map((r) => r.id), ['J1']);
  // One verdict on its own, without the list around it.
  assert.equal(readReply(JSON.stringify(row('J9', 'apply', 90))).vet[0].id, 'J9');
  // A whole profile still imports, and prose-only replies say what went wrong.
  assert.ok(readReply(reply).profile.titles.core.length === 2);
  assert.throws(() => readReply('I could not open those links, sorry.'), /No JSON found/);
  assert.throws(() => readReply('```json\n{ "results": [ { "id": "J1", "verdi'), /cut off/);
});

await test('the vetting prompt also asks a GPT how it scores, and one reply teaches the tool', () => {
  const c = newClient('Ijaz');
  c.profile = civil;
  const add = (jid, title, location, description) => {
    const j = { id: jid.toLowerCase(), jid, title, company: 'Co ' + jid, location, postedText: '3 hours ago', postedHours: 3, description, url: 'https://x.com/' + jid, capturedAt: Date.now(), status: 'captured',
      applicants: 'Over 200 applicants', details: 'Employment type: Full-time; Industries: Construction' };
    j.screen = screenJob(j, c);
    c.jobs.push(j);
    return j;
  };
  add('J1', 'Site Engineer', 'London', siteJd + ' ' + siteJd);
  add('J2', 'Site Services Engineer', 'London', plantJd + ' ' + plantJd);
  add('J3', 'Assistant Project Manager', 'Manchester', siteJd + ' ' + siteJd);
  add('J4', 'Agent', 'Greater Manchester', '');
  assert.equal(modelAsk(c), 'first');
  const ask = vetPrompt(c, c.jobs);
  assert.match(ask, /SECOND PART OF YOUR REPLY: HOW YOU SCORE/);
  assert.match(ask, /1\. FACTORS\.[\s\S]*7\. THRESHOLDS\./);
  assert.match(ask, /Applicants: Over 200 applicants\nLinkedIn labels: Employment type: Full-time; Industries: Construction/);
  assert.match(ask, /contract_role, permanent_role/);
  // The reply shape shown to the GPT is itself a reply the tool can read.
  const shape = readReply(ask.slice(ask.lastIndexOf('```json'), ask.indexOf('\nJOBS\n')));
  assert.ok(shape.vet.length === 1 && normalizeModel(shape.model).factors.length >= 2);
  // With no ask, the reply is the plain list it always was.
  assert.match(vetPrompt(c, c.jobs, null), /nothing else:\n\n```json\n\[\n  \{\n    "id"/);
  assert.doesNotMatch(vetPrompt(c, c.jobs, null), /scoring_model/);

  // The GPT answers both parts. The verdicts are recorded first, so "predicted" stays empty:
  // the tool had no prediction of its own for these jobs.
  const answer = '```json\n' + JSON.stringify({ results: [row('J1', 'apply', 82), row('J2', 'skip', 19), row('J3', 'maybe', 60), row('J4', 'maybe', 25)], scoring_model: rulesObject }, null, 1) + '\n```';
  const done = applyParts(c, readReply(answer)).join(', ');
  assert.match(done, /4 of 4 verdicts applied, scoring model saved \(5 factors\), predictions are off by [\d.]+ points on average over 3 checked/);
  assert.ok(c.model && c.jobs.every((j) => j.vet.by === 'gpt' && j.vet.predicted === null));
  assert.equal(c.calib.n, 3, 'the role without a description is not used to measure the rules');
  assert.equal(modelAsk(c), null, 'nothing more is asked until new real scores disagree with the rules');

  // Rules that cannot be used must not cost the verdicts that came with them.
  const d = newClient('Dana');
  d.profile = profile;
  d.jobs.push({ id: 'a', jid: 'J1', title: 'Product Manager', company: 'Acme', location: 'Austin, TX', description: longJd, url: 'https://x.com/a', capturedAt: Date.now(), status: 'sent' });
  const kept = applyParts(d, readReply(JSON.stringify({ results: [row('J1', 'apply', 80)], scoring_model: { thresholds: {}, factors: [] } }))).join(', ');
  assert.match(kept, /1 of 1 verdicts applied, the scoring rules in the reply could not be used/);
  assert.ok(d.jobs[0].status === 'approved' && !d.model);
  assert.throws(() => applyParts(d, { model: { factors: [] } }), /no usable factors/);
});

await test('once the rules drift, the vetting prompt asks the GPT to correct them', () => {
  // gptClient: 8 real scores, each 12 points under what the rules say, with one factor flagged.
  assert.ok(drifting(gptClient));
  assert.equal(modelAsk(gptClient), 'correct');
  const waitingJob = gptClient.jobs.at(-1);
  const ask = vetPrompt(gptClient, [waitingJob]);
  assert.match(ask, /SECOND PART OF YOUR REPLY: CORRECT YOUR SCORING RULES/);
  assert.match(ask, /Across the 8 roles you have really scored, those predictions are off by [\d.]+ points on average/);
  assert.match(ask, /YOUR CURRENT RULES\n```json\n\{\n "scoring_model"/);
  assert.equal((ask.match(/^### \w+: /gm) || []).length, 4, 'the four worst mismatches, not all of them');
  assert.match(ask, /"results": \[\n    \{\n      "id"[\s\S]*"factor_scores"[\s\S]*"scoring_model": \{ "thresholds"/);
  // The first set of rules is corrected as soon as it is seen to be off; a set that has already
  // been rewritten is only questioned again once 5 new real scores are in.
  const justWritten = { ...gptClient, modelAt: Date.now() + 60000 };
  assert.equal(modelAsk({ ...justWritten, modelRounds: 0 }), 'correct');
  assert.equal(modelAsk({ ...justWritten, modelRounds: 1 }), null);
  assert.equal(modelAsk({ ...gptClient, modelRounds: 1 }), 'correct', '8 real scores since the rules were written');
  // Asked three times at most for one set of rules, and not again once new rules have arrived.
  gptClient.correctionAsks = 3;
  assert.equal(modelAsk(gptClient), null);
  const done = applyParts(gptClient, readReply(JSON.stringify({ results: [row(waitingJob.jid, 'apply', 80)], scoring_model: rulesObject }))).join(', ');
  assert.match(done, /1 of 1 verdicts applied, scoring model saved/);
  assert.deepEqual([gptClient.correctionAsks, gptClient.modelRounds, modelAsk(gptClient)], [0, 1, null]);
  assert.ok(waitingJob.vet.predicted > 0, 'the prediction kept is the one made before the reply, under the old rules');
});

// ---------- what the first real set of GPT rules showed (2026-11-28) ----------
// These rules have the shape a real client GPT sent back. The roles and scores are made up.
const realShape = () => normalizeModel({ scoring_model: { thresholds: { apply: 80, maybe: 60 }, factors: [
  { name: 'Sector', weight: 40, looks_at: 'description', default_percent: 75, levels: [
    { label: 'specialist experience demanded', percent: 20, match: ['proven experience as a site engineer in infrastructure projects'] },
    { label: 'building work', percent: 100, match: ['residential', 'commercial building'] },
    { label: 'factory work', percent: 0, match: ['food manufacturing', 'industrial maintenance'] } ] },
  { name: 'Skills', weight: 30, type: 'count', looks_at: 'description', full_marks_at: 40, default_percent: 40, match: ['setting out', 'health and safety', 'subcontractor', 'quality', 'drawings'] },
  { name: 'Title', weight: 30, looks_at: 'title', default_percent: 20, levels: [
    { label: 'target title', percent: 100, when: 'core_title' }, { label: 'near title', percent: 85, when: 'adjacent_title' },
    { label: 'no description to go on', percent: 0, when: 'no_description' } ] } ],
  hard_blockers: [{ label: 'reposted vacancy', when: 'reposted' }, { label: 'wrong trade', looks_at: 'title', match: ['site services engineer', 'maintenance engineer'] },
    { label: 'cannot judge without a description', when: 'no_description' }],
  caps: [{ label: 'missing job description', when: 'no_description', max_score: 25 },
    { label: 'standalone quantity surveyor', match: ['quantity surveyor'], when: 'title_not_listed', looks_at: 'title', max_score: 60 }],
  adjustments: [{ label: 'agency', points: -5, looks_at: 'company', match: ['recruitment'] }] } });

await test('a rule with a phrase and a test needs both', () => {
  const rules = realShape();
  const capped = (title) => gptScore({ title, company: 'Co', location: 'London', description: siteJd + ' residential' }, rules, civil).caps.map((c) => c.label);
  assert.deepEqual(capped('Quantity Surveyor'), ['standalone quantity surveyor']);
  assert.deepEqual(capped('Assistant Quantity Surveyor'), [], 'a listed title is not a standalone surveyor, though the phrase is in it');
  assert.deepEqual(capped('Fall Protection Engineer'), [], 'nor is every unlisted title (it was, while either condition was enough)');
});

await test('rules about a missing description do not sink search results', () => {
  const c = newClient('Rules');
  c.profile = civil;
  c.model = realShape();
  // A search result: title, company, place and age, no description yet.
  const card = { title: 'Site Engineer', company: 'Co', location: 'London', postedHours: 3, postedText: '3 hours ago', description: '' };
  const r = gptScore(card, c.model, civil);
  assert.deepEqual([r.raw, r.asIs, r.best, r.blocked], [72, 25, 100, []], 'expected with a description, as it stands without one, and at best');
  const seen = screenJob(card, c);
  assert.deepEqual([seen.score, seen.verdict, seen.gpt.asIs], [72, 'vet', 25], 'the result is kept so that its description gets read');
  assert.ok(seen.reasons.some((x) => /Sent without its description the GPT would give about 25/.test(x.text)));
  // Once the description is there, those rules no longer apply at all.
  const read = gptScore({ ...card, description: siteJd + ' residential' }, c.model, civil);
  assert.deepEqual([read.raw, read.asIs, read.caps.length], [100, 100, 0]);
  // A result the GPT would refuse whatever its description says is still dropped at once.
  assert.equal(screenJob({ ...card, title: 'Site Services Engineer' }, c).verdict, 'skip');
  assert.equal(screenJob({ ...card, postedText: 'Reposted 3 hours ago' }, c).verdict, 'skip');
});

await test('a blocked role keeps its number unless this GPT marks blocked roles down', () => {
  const c = newClient('Rules');
  c.profile = civil;
  c.model = realShape();
  const job = { title: 'Site Engineer', company: 'Co', location: 'London', postedHours: 3, postedText: 'Reposted 3 hours ago', description: siteJd + ' residential' };
  let seen = screenJob(job, c);
  assert.deepEqual([seen.score, seen.verdict, seen.gpt.verdict, seen.gpt.blocked], [100, 'skip', 'skip', true], 'what the GPT reports: a high number and skip');
  // This GPT gives blocked roles about what the rules say: nothing is capped.
  const open = [70, 60, 80, 50].map((raw) => ({ raw, actual: raw - 4, verdict: 'skip' }));
  const same = calibrate([...open, { raw: 76, actual: 74, verdict: 'skip', blocked: true }, { raw: 64, actual: 60, verdict: 'skip', blocked: true }], c.model.thresholds);
  assert.equal(same.blockCap, null);
  assert.ok(same.mae < 2, 'blocked roles are part of the fit: ' + same.mae);
  // Another GPT gives blocked roles next to nothing: their number is capped at what it gave.
  const low = calibrate([...open, { raw: 76, actual: 10, verdict: 'skip', blocked: true }, { raw: 64, actual: 14, verdict: 'skip', blocked: true }, { raw: 70, actual: 12, verdict: 'skip', blocked: true }], c.model.thresholds);
  assert.equal(low.blockCap, 12);
  assert.ok(low.mae < 4, 'and the open roles are fitted on their own: ' + low.mae);
  c.calib = low;
  seen = screenJob(job, c);
  assert.deepEqual([seen.score, seen.verdict], [12, 'skip']);
});

await test('the label follows the scores from which the GPT really says maybe and apply', () => {
  // A real pattern: "maybe from 60, apply from 80" on paper, but skip up to 76 and maybe at 78 and 82.
  const said = [[19, 'skip'], [54, 'skip'], [76, 'skip'], [56, 'skip'], [55, 'skip'], [45, 'skip'], [38, 'skip'], [63, 'skip'], [82, 'maybe'], [49, 'skip'], [78, 'maybe']];
  const cal = calibrate(said.map(([actual, verdict]) => ({ raw: actual, actual, verdict })), { apply: 80, maybe: 60 });
  assert.deepEqual(cal.cut, { apply: 101, maybe: 77 }, 'maybe from 77; no apply line, because it has approved nothing');
  // A 96 it skipped (a hard rule decided, not the number) and an 80 it skipped do not move the maybe line, and
  // once it has approved two roles the apply line is read off those.
  const more = [...said, [96, 'skip'], [80, 'skip'], [91, 'maybe']];
  assert.deepEqual(calibrate(more.map(([actual, verdict]) => ({ raw: actual, actual, verdict })), { apply: 80, maybe: 60 }).cut, { apply: 101, maybe: 77 });
  assert.deepEqual(calibrate([...more, [88, 'apply'], [93, 'apply']].map(([actual, verdict]) => ({ raw: actual, actual, verdict })), { apply: 80, maybe: 60 }).cut, { apply: 85, maybe: 77 });
  assert.equal(cal.agree, 100);
  assert.equal(calibrate(said.slice(0, 6).map(([actual, verdict]) => ({ raw: actual, actual, verdict })), { apply: 80, maybe: 60 }).cut, null, 'too few verdicts to tell');
  const c = newClient('Rules');
  c.profile = civil;
  c.model = realShape();
  const job = { title: 'Project Engineer', company: 'Co', location: 'London', postedHours: 3, postedText: '3 hours ago', description: siteJd };
  assert.deepEqual([screenJob(job, c).score, screenJob(job, c).gpt.verdict], [96, 'apply']);
  c.calib = { ...cal, a: 1, b: 0, mae: 6 };
  assert.equal(screenJob(job, c).gpt.verdict, 'maybe', 'a GPT that has approved nothing is never shown as likely to approve');
  c.calib = { ...cal, a: 1, b: -26, mae: 6 };
  const seen = screenJob(job, c);
  assert.deepEqual([seen.score, seen.gpt.verdict, seen.verdict], [70, 'skip', 'borderline'], 'labelled as this GPT would call it; within reach of its real maybe line, so still worth a slot');
  // Not within reach: the stated "maybe from 60" would have kept this one, the real line of 77 does not.
  c.calib = { ...cal, a: 1, b: -30, mae: 6 };
  assert.deepEqual([screenJob(job, c).score, screenJob(job, c).verdict], [66, 'skip']);
  // Predictions that have been running 14 points off widen what counts as within reach.
  c.calib.forecast = { n: 0, mae: null, bias: null, recent: { n: 6, mae: 14, bias: 14 } };
  assert.equal(screenJob(job, c).verdict, 'borderline');
});

await test('a verdict given without the description is not used to measure the rules', () => {
  const c = newClient('Rules');
  c.profile = civil;
  c.model = realShape();
  const add = (jid, description) => { const j = { id: jid, jid, title: 'Site Engineer', company: 'Co ' + jid, location: 'London', postedHours: 3, postedText: '3 hours ago', description, url: 'https://x.com/' + jid, capturedAt: Date.now(), status: 'sent' }; j.screen = screenJob(j, c); c.jobs.push(j); return j; };
  const blind = add('B1', '');
  ['A1', 'A2', 'A3'].forEach((id) => add(id, siteJd + ' residential'));
  applyParts(c, { vet: [row('B1', 'maybe', 25), row('A1', 'apply', 90), row('A2', 'apply', 88), row('A3', 'maybe', 79)] });
  assert.equal(blind.vet.blind, true);
  assert.equal(c.jobs[1].vet.blind, undefined);
  // Its description arrives later (the next sweep reads it): the old verdict still says nothing about the rules.
  blind.description = siteJd + ' residential';
  assert.equal(learn(c).n, 3);
  // A verdict recorded before the flag existed is recognised by what the GPT wrote.
  delete blind.vet.blind;
  blind.vet.reason = 'The job description is missing, so the essential requirements cannot be counted reliably.';
  assert.equal(learn(c).n, 3);
  blind.vet.reason = 'Strong match on site experience.';
  assert.equal(learn(c).n, 4);
});

await test('rules that only describe the roles the GPT had in front of it are found and sent back', () => {
  const c = newClient('Rules');
  c.profile = civil;
  c.model = realShape();
  assert.equal(ruleUse(c), null, 'needs enough postings to say anything');
  // Twenty postings: most say nothing the Sector factor knows, a few name a sector.
  for (let i = 0; i < 20; i++) {
    const plain = siteJd.replace('residential schemes', 'new schemes'); // names no sector the rules know
    const text = i < 3 ? plain + ' This is a residential development.' : i === 3 ? plantJd : plain;
    const j = { id: 'p' + i, jid: 'P' + i, title: i === 5 ? 'Quantity Surveyor' : 'Site Engineer', company: i < 2 ? 'Acme Recruitment' : 'Co' + i, location: 'London', postedHours: 3, postedText: '3 hours ago', description: text, url: 'https://x.com/p' + i, capturedAt: Date.now(), status: i < 6 ? 'sent' : 'captured' };
    j.screen = screenJob(j, c);
    c.jobs.push(j);
  }
  applyParts(c, { vet: [row('P0', 'apply', 70), row('P1', 'maybe', 62), row('P2', 'apply', 72), row('P3', 'skip', 20), row('P4', 'skip', 55), row('P5', 'skip', 40)] });
  const use = c.modelUse;
  assert.equal(use.postings, 20);
  assert.deepEqual(use.factors, [{ name: 'Sector', onDefault: 16 }, { name: 'Title', onDefault: 1 }]);
  assert.deepEqual(use.rare.map((r) => r.label), ['specialist experience demanded', 'factory work', 'standalone quantity surveyor', 'wrong trade']);
  const fix = correctionPrompt(c);
  assert.match(fix, /HOW YOUR RULES BEHAVE ON THE 20 POSTINGS MY TOOL HAS READ FOR THIS CLIENT/);
  assert.match(fix, /"Sector": no level matched for 16 of the 20 postings/);
  assert.match(fix, /"specialist experience demanded" \(level of Sector\) matched none of them/);
  assert.match(fix, /RULES THAT WORK ON POSTINGS YOU HAVE NOT SEEN/);
  assert.match(fix, /A rule that has both only applies when both are true/);
  // The first request for rules no longer tells the GPT to hit every score.
  const first = vetPrompt({ ...c, model: null }, c.jobs.slice(6, 8), 'first');
  assert.doesNotMatch(first, /must reproduce/);
  assert.match(first, /without a special rule for any single role/);
  const snap = snapshot({ clients: [c] })[0].scoring_accuracy;
  assert.deepEqual(snap.rules_on_postings_read, { postings: 20, rules_matching_one_or_none: 4, factors_mostly_on_default: ['Sector: 16'] });
});

await test('figures made by an older version are worked out again after an update', () => {
  const c = newClient('Rules');
  c.profile = civil;
  c.model = realShape();
  const j = { id: 'w', jid: 'W1', title: 'Site Engineer', company: 'Co', location: 'London', postedHours: 3, postedText: '3 hours ago', description: '', url: 'https://x.com/w', capturedAt: Date.now(), status: 'captured',
    screen: { score: 20, verdict: 'skip', reasons: [], gpt: { verdict: 'skip' } } };
  c.jobs.push(j);
  c.engineRev = 1;
  assert.equal(refresh(c), true);
  assert.deepEqual([c.engineRev, j.screen.score, j.screen.verdict], [ENGINE_REV, 72, 'vet']);
  assert.equal(refresh(c), false, 'only once');
  assert.equal(refresh(newClient('No rules')), false);
});

await test('a correction that does not bring the scored roles closer is not applied', () => {
  // Nine roles the rules get right and two they get badly wrong: a straight line through all of
  // them moves the nine away from their scores and barely helps the two.
  const pairs = [[38, 63], [38, 56], [89, 78], [80, 82], [55, 54], [75, 76], [19, 19], [55, 55], [45, 45], [38, 38], [49, 49]];
  const cal = calibrate(pairs.map(([raw, actual]) => ({ raw, actual, verdict: 'skip' })), { apply: 80, maybe: 60 });
  assert.deepEqual([cal.a, cal.b, cal.mae, cal.maeRaw], [1, 0, 5.3, 5.3]);
  // A steady offset is still corrected.
  assert.ok(calibrate(pairs.map(([raw]) => ({ raw, actual: raw - 10, verdict: 'skip' })), { apply: 80, maybe: 60 }).b < -5);
});

await test('first rules that only fit the roles they were written from are rewritten once', () => {
  const c = newClient('Rules');
  c.profile = civil;
  // The shape of a real first answer: sound general rules, plus one cap quoted from each role it had just scored.
  const shape = exportModel(realShape()).scoring_model;
  ['proven site experience on piling works', 'temporary works coordinator responsibilities', 'build and lead high performing project teams', 'previous marine experience is beneficial']
    .forEach((p, i) => shape.caps.push({ label: 'one role ' + (i + 1), max_score: 40 + i, match: [p], looks_at: 'description' }));
  const plain = siteJd.replace('residential schemes', 'new schemes');
  const add = (i, status) => { const j = { id: 'q' + i, jid: 'Q' + i, title: i % 7 === 0 ? 'Project Engineer' : 'Site Engineer', company: 'Co' + i, location: 'London', postedHours: 3, postedText: '3 hours ago',
    description: i % 5 === 0 ? plain + ' A residential development.' : plain, url: 'https://x.com/q' + i, capturedAt: Date.now(), status }; j.screen = screenJob(j, c); c.jobs.push(j); return j; };
  for (let i = 0; i < 32; i++) add(i, i < 6 ? 'sent' : 'captured');
  // The GPT's scores for the six are exactly what its rules give: on those roles the rules look perfect.
  const rules = normalizeModel({ scoring_model: shape });
  const first = c.jobs.slice(0, 6).map((j) => row(j.jid, 'skip', gptScore(j, rules, civil).raw));
  applyParts(c, { vet: first, model: { scoring_model: shape } });
  assert.deepEqual([c.calib.n, c.calib.maeRaw, drifting(c), c.modelRounds], [6, 0, false, 0]);
  assert.ok(overfit(c), JSON.stringify(c.modelUse.rare.map((r) => r.label)));
  assert.equal(modelAsk(c), 'correct', 'not because the scores are off, but because the rules say little about new roles');
  const ask = vetPrompt(c, [c.jobs[10]]);
  assert.match(ask, /\d+ of your rules have matched one posting or none out of the 32 the tool has read/);
  assert.doesNotMatch(ask, /those predictions are off by/);
  assert.match(ask, /"one role 1" \(cap\) matched none of them/);
  let report = snapshot({ clients: [c] })[0].scoring_accuracy;
  assert.deepEqual([report.next_vetting_prompt_also_asks_for, report.scores_shown_before_sending, report.rules_rewritten_times], ['corrected scoring rules', 'none yet', 0]);

  // The GPT rewrites them in general terms. A rewritten set is not questioned again without new evidence.
  c.modelAt -= 60000;
  applyParts(c, { vet: [row('Q10', 'skip', c.jobs[10].screen.score)], model: exportModel(realShape()) });
  assert.deepEqual([c.modelRounds, modelAsk(c)], [1, null]);
  // The verdict that came with the rewrite is still on record as a forecast made by the earlier rules.
  assert.deepEqual([c.calib.forecast.n, c.calib.forecast.recent.n], [0, 1]);
  assert.equal(snapshot({ clients: [c] })[0].scoring_accuracy.scores_shown_before_sending.of_them_since_these_rules, 0);

  // New evidence, a minute later: five roles whose score, shown before sending, turned out 20 points too high.
  c.modelAt -= 60000;
  c.jobs[10].vettedAt = c.modelAt; // the verdict that came in the same reply as the rewritten rules
  const next = c.jobs.slice(11, 16);
  applyParts(c, { vet: next.map((j) => row(j.jid, 'skip', j.screen.score - 20)) });
  // Counted since the rewritten rules: the five. Counted over the last roles sent under any rules: those five
  // and the one whose verdict came with the rewrite, which the earlier rules had forecast exactly.
  assert.deepEqual(c.calib.forecast, { n: 5, mae: 20, bias: 20, big: 5, recent: { n: 6, mae: 16.7, bias: 16.7, big: 5 } });
  assert.ok(drifting(c));
  assert.equal(modelAsk(c), 'correct');
  assert.match(vetPrompt(c, [c.jobs[20]]), /For the last 5 roles you scored, the score the tool expected was off by 20 points on average\./);
  report = snapshot({ clients: [c] })[0].scoring_accuracy;
  assert.deepEqual(report.scores_shown_before_sending, { roles: 6, average_error_points: 16.7, shown_too_high_by: 16.7, of_them_since_these_rules: 5 });

  // A real second batch: 4, 12, 12, 22, 17 and 3 points off, some too high and some too low. That is under
  // 12 on average, but two clear misses are enough to show the GPT and ask for corrected rules.
  const d = newClient('Rules');
  d.profile = civil;
  d.model = realShape();
  d.modelAt = Date.now() - 60000;
  d.modelRounds = 1;
  [[69, 73], [79, 91], [68, 56], [74, 96], [80, 63], [77, 80]].forEach(([predicted, score], i) => d.jobs.push({ id: 'f' + i, jid: 'F' + i, title: 'Site Engineer', company: 'Co' + i, location: 'London',
    description: siteJd + ' ' + siteJd, url: 'https://x.com/f' + i, capturedAt: Date.now(), vettedAt: Date.now(), status: 'rejected', vet: { by: 'gpt', score, predicted, verdict: 'skip', reason: 'r' } }));
  learn(d);
  assert.deepEqual([d.calib.forecast.n, d.calib.forecast.mae, d.calib.forecast.bias, d.calib.forecast.big], [6, 11.7, -2, 2]);
  assert.equal(modelAsk(d), 'correct');
  d.jobs[3].vet.score = 80; // without the second clear miss, 9 points on average is left alone
  d.jobs[4].vet.score = 70;
  learn(d);
  assert.deepEqual([d.calib.forecast.big, d.calib.forecast.mae <= 10, modelAsk(d)], [0, true, d.calib.maeRaw > 12 ? 'correct' : null]);
});

// ---------- the sweep, with Chrome and LinkedIn faked ----------
await test('sweep reads every result page first, then opens the strongest roles', async () => {
  pace.scale = 0;
  const sweeper = newClient('Dana Reyes');
  sweeper.profile = profile;
  sweeper.model = model;
  const card = (id, title, company, location = 'Austin, TX') => ({ id: String(id), title, company, location, postedText: '2 hours ago' });
  // What LinkedIn shows for each of the three searches, by the "start" number in the address (25 results a
  // page in real life). The first search has a second page with five more roles and two repeats. The
  // second gives its first page back again when asked for the second, as when the page number is
  // ignored. The third never settles, as a frozen background tab would: the script injected into it never returns.
  const firstPage = [...Array.from({ length: 30 }, (_, i) => card(200 + i, 'Senior Product Manager', 'Core' + i)), card(100, 'Product Owner', 'Own0', 'Dallas, TX')];
  const shown = [
    { 0: [card(900, 'Product Marketing Intern', 'Foo'), ...Array.from({ length: 30 }, (_, i) => card(100 + i, 'Product Owner', 'Own' + i, 'Dallas, TX'))],
      25: [...Array.from({ length: 5 }, (_, i) => card(400 + i, 'Senior Product Manager', 'More' + i)), card(100, 'Product Owner', 'Own0', 'Dallas, TX'), card(101, 'Product Owner', 'Own1', 'Dallas, TX')] },
    { 0: firstPage, 25: firstPage },
    null,
  ];
  let tabsClosed = 0, at = null;
  const visited = [], order = [];
  const listeners = new Set();
  globalThis.chrome = {
    tabs: {
      create: async () => ({ id: 7 }), get: async () => ({ id: 7 }), remove: async () => { tabsClosed++; },
      update: async (id, info) => {
        visited.push(info.url);
        const u = new URL(info.url);
        const start = u.searchParams.get('start') || '0';
        u.searchParams.delete('start');
        if (!order.includes(u.toString())) order.push(u.toString());
        at = { search: order.indexOf(u.toString()), start };
        queueMicrotask(() => [...listeners].forEach((l) => l(7, { status: 'complete' })));
      },
      onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
    },
    scripting: { executeScript: ({ func }) => (!shown[at.search] ? new Promise(() => {})
      : Promise.resolve([{ result: func.name === 'extractCards' ? { cards: shown[at.search][at.start] || [], signedOut: false, place: 'United States' } : null }])) },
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
  // A role queued by an earlier version: it has its description, but its applicant count and LinkedIn labels were never read.
  const unlabelled = old('old3', 'Product Owner', 'Labels Ltd', { url: 'https://www.linkedin.com/jobs/view/779/', description: longJd + ' ' + longJd });
  sweeper.jobs.push(vetted, gone, fixable, unlabelled);
  sweeper.seq = 5;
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
    // The parts of the real page the sweep reads (markup copied from a posting fetched on 2026-11-28).
    return { ok: true, status: 200, text: async () => `<figure class="num-applicants__figure"><figcaption class="num-applicants__caption">
            Be among the first 25 applicants
          </figcaption></figure>
<div class="show-more-less-html__markup">${longJd} ${longJd}</div>
<li><h3 class="description__job-criteria-subheader">
            Seniority level
          </h3>
          <span class="description__job-criteria-text description__job-criteria-text--criteria">
            Not Applicable
          </span></li>
<li><h3 class="description__job-criteria-subheader">Employment type</h3>
<span class="description__job-criteria-text description__job-criteria-text--criteria">
              Full-time
          </span></li>
<li><h3 class="description__job-criteria-subheader">Industries</h3><span class="description__job-criteria-text">Software Development &amp; IT</span></li>` };
  };
  // What the caller is told to write to storage, and when.
  const saves = [];
  const hooks = { save: async () => { saves.push({ searchesLeft: sweeper.sweep.queue.length, tab: sweeper.sweep.tabId, repairsLeft: sweeper.sweep.repair.length }); } };
  try {
    assert.equal(startSweep(sweeper).searchesTotal, 3);
    assert.deepEqual(sweeper.sweep.repair, ['old1', 'old2', 'old3']);
    // Someone else has taken over (a side panel opened): the step does nothing at all.
    await sweepStep(sweeper, 5000, { stop: async () => true });
    assert.deepEqual([sweeper.sweep.repair.length, sweeper.sweep.queue.length, saves.length, visited.length], [3, 3, 0, 0]);
    for (let i = 0; i < 20 && sweeper.sweep.status === 'running'; i++) await sweepStep(sweeper, 5000, hooks);
  } finally { globalThis.fetch = realFetch; delete globalThis.chrome; pace.scale = 1; pace.tabMs = 25000; }
  const sw = sweeper.sweep;
  const found = sweeper.jobs.filter((j) => j.source === 'sweep');
  assert.equal(sw.status, 'done', sw.note);
  assert.equal(sw.seen, 66, '31 and 30 results on the two first pages that loaded, 5 more on a second page; a result shown twice counts once');
  assert.equal(sw.opened, 40, 'one sweep reads 40 job descriptions at most');
  assert.equal(found.length, 40);
  const titles = found.map((j) => j.title);
  assert.ok(titles.slice(0, 30).every((t) => t === 'Senior Product Manager'), 'core titles from the second search are opened before weaker ones from the first');
  assert.ok(!titles.includes('Product Marketing Intern'));
  assert.equal(sw.skipped, 66 - 40);
  // A result page that never settles is given up on after a time limit instead of hanging the sweep.
  assert.equal(sw.unread, 1);
  assert.match(sw.note, /1 of 5 LinkedIn search pages could not be read/);
  // Progress is written down before each slow page read: the search is already off the list and the tab is on record.
  // (Pages still to read: the second pages of the first two searches join the list as their first pages turn out full.)
  assert.deepEqual(saves.slice(0, 5).map((x) => [x.searchesLeft, x.tab, x.repairsLeft]), [[2, 7, 0], [2, 7, 0], [2, 7, 0], [1, 7, 0], [0, 7, 0]]);
  // The tab is used for the three result pages only, never for a job page, and is closed once.
  assert.equal(visited.length, 5);
  // Further pages: the first page of every search is read before the second of any, a search stops
  // when a page brings nothing new, and the search whose page never loaded is not asked for more.
  assert.deepEqual(visited.map((u) => new URL(u).searchParams.get('start') || '0'), ['0', '0', '0', '25', '25']);
  assert.equal(new Set(visited.slice(0, 3)).size, 3);
  assert.ok(found.some((j) => j.company === 'More0') && found.filter((j) => j.title === 'Senior Product Manager').length === 35, 'roles from a second page are read like any other');
  assert.ok(visited.every((u) => /linkedin\.com\/jobs\/search/.test(u)));
  assert.deepEqual([tabsClosed, sw.tabId], [1, null]);
  // Descriptions: one request at a time, and a refused request is retried instead of lost.
  assert.equal(overlapped, false, 'public copies must never be requested at the same time');
  assert.equal(sw.refused, 3);
  assert.ok(sw.gap > 900, 'after a refusal the rest of the sweep leaves a longer gap');
  assert.ok(found.every((j) => j.description.length > 300 && j.screen.gpt), 'every role still gets its description, including the three that were refused once');
  // Repairs: the readable posting gets its description and a fresh score; the one that is gone
  // is tried once, counted, and dropped from repairs after a second miss.
  assert.ok(fixable.description.length > 300 && fixable.screen.gpt, 'a queued role without a description is repaired');
  assert.deepEqual([gone.description, gone.repairTries, sw.repairTried, sw.repaired], ['', 1, 3, 2]);
  // Applicant counts and LinkedIn's labels are read from the same page, for new roles and for ones already waiting.
  const labels = 'Employment type: Full-time; Industries: Software Development & IT';
  assert.ok(found.every((j) => j.applicants === 'Be among the first 25 applicants' && j.details === labels), 'an empty label ("Not Applicable") is left out');
  assert.deepEqual([fixable.details, unlabelled.details, unlabelled.applicants], [labels, labels, 'Be among the first 25 applicants']);
  assert.equal(gone.details, undefined, 'a posting that could not be read is asked again next time');
  assert.equal(vetted.description.length, 400);
  const summary = sweepSummary(sweeper);
  assert.deepEqual([summary.requests_linkedin_refused, summary.descriptions_repair_attempted, summary.descriptions_repaired, summary.job_pages_read], [3, 3, 2, 40]);
  assert.equal(summary.result_pages_read, 4);
  assert.equal(summary.search_pages_unread, 1);
  assert.deepEqual(startSweep(sweeper).repair, ['old1'], 'a second sweep tries the missing posting once more, and no longer the roles whose labels are now known');
  gone.repairTries = 2;
  assert.deepEqual(startSweep(sweeper).repair, []);
  // Nothing can stay "running" for ever: a sweep left unfinished for 40 minutes is closed (one still working after 39 is not).
  sweeper.sweep.startedAt = Date.now() - 39 * 60000;
  await sweepStep(sweeper, 1);
  assert.notEqual(sweeper.sweep.status === "done" && /40 minutes/.test(sweeper.sweep.note), true);
  sweeper.sweep.startedAt = Date.now() - 41 * 60000;
  await sweepStep(sweeper, 1000);
  assert.equal(sweeper.sweep.status, 'done');
  assert.match(sweeper.sweep.note, /40 minutes/);
});

await test('a sweep reads a search to its last page, up to twelve pages a search and forty-five in all', async () => {
  pace.scale = 0;
  const c = newClient('Deep');
  c.profile = civil; // "Site Engineer" covers "Graduate Site Engineer": three searches
  // A LinkedIn where every search always has another full page of results nobody has seen.
  const visited = [], order = [];
  let at = null;
  const listeners = new Set();
  globalThis.chrome = {
    tabs: { create: async () => ({ id: 7 }), get: async () => ({ id: 7 }), remove: async () => {},
      update: async (id, info) => {
        visited.push(info.url);
        const u = new URL(info.url);
        const start = Number(u.searchParams.get('start') || 0);
        u.searchParams.delete('start');
        if (!order.includes(u.toString())) order.push(u.toString());
        at = { search: order.indexOf(u.toString()), start };
        queueMicrotask(() => [...listeners].forEach((l) => l(7, { status: 'complete' })));
      },
      onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) } },
    scripting: { executeScript: async ({ func }) => [{ result: func.name === 'extractCards' ? { signedOut: false, place: 'United Kingdom',
      cards: Array.from({ length: 25 }, (_, i) => ({ id: String(1000000 + at.search * 10000 + at.start + i), title: 'Site Engineer', company: `Co ${at.search}-${at.start + i}`, location: 'London', postedText: '2 hours ago' })) } : null }] },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => `<div class="show-more-less-html__markup">${siteJd} ${siteJd}</div>` });
  try {
    assert.equal(startSweep(c).searchesTotal, 3);
    for (let i = 0; i < 60 && c.sweep.status === 'running'; i++) await sweepStep(c, 5000);
  } finally { globalThis.fetch = realFetch; delete globalThis.chrome; pace.scale = 1; }
  const starts = (k) => visited.filter((u) => { const x = new URL(u); x.searchParams.delete('start'); return x.toString() === order[k]; }).map((u) => Number(new URL(u).searchParams.get('start') || 0));
  const twelve = Array.from({ length: 12 }, (_, i) => i * 25);
  assert.deepEqual([0, 1, 2].map(starts), [twelve, twelve, twelve], 'twelve pages of each search, never a thirteenth');
  assert.deepEqual(visited.slice(0, 3).map((u) => new URL(u).searchParams.get('start') || '0'), ['0', '0', '0'], 'the first page of every search before the second of any');
  const summary = sweepSummary(c);
  assert.deepEqual([summary.status, summary.result_pages_read, summary.results_seen, summary.job_pages_read, summary.added_to_queue], ['done', 36, 900, 40, 40]);
  // What each search brought, so it can be seen which ones find new roles.
  assert.deepEqual(summary.searches.map((x) => [x.label, x.pages, x.results]), [
    ['Site Engineer, Assistant Project Manager, Assistant Quantity Surveyor', 12, 300], ['Project Engineer, Project Coordinator', 12, 300], ['Assistant Site Manager, Section Engineer', 12, 300]]);
  assert.equal(summary.searches.reduce((p, x) => p + x.fresh, 0), 900);
  assert.equal(summary.searches.reduce((p, x) => p + x.added, 0), 40);

  // With more searches than that allows, the sweep stops at forty-five pages in all.
  const wide = newClient('Wide');
  wide.profile = normalizeProfile({ country: 'United Kingdom', remote_ok: false, locations: ['London, United Kingdom'],
    titles: { core: ['Site Engineer', 'Setting Out Engineer', 'Section Engineer', 'Project Engineer', 'Assistant Site Manager', 'Assistant Project Manager'],
      adjacent: ['Assistant Quantity Surveyor', 'Graduate Quantity Surveyor', 'Junior Estimator', 'Assistant Planner'], stretch: ['Graduate Construction Manager'] } });
  visited.length = 0; order.length = 0;
  pace.scale = 0;
  globalThis.chrome = {
    tabs: { create: async () => ({ id: 7 }), get: async () => ({ id: 7 }), remove: async () => {},
      update: async (id, info) => {
        visited.push(info.url);
        const u = new URL(info.url);
        const start = Number(u.searchParams.get('start') || 0);
        u.searchParams.delete('start');
        if (!order.includes(u.toString())) order.push(u.toString());
        at = { search: order.indexOf(u.toString()), start };
        queueMicrotask(() => [...listeners].forEach((l) => l(7, { status: 'complete' })));
      },
      onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) } },
    scripting: { executeScript: async ({ func }) => [{ result: func.name === 'extractCards' ? { signedOut: false, place: 'United Kingdom',
      cards: Array.from({ length: 25 }, (_, i) => ({ id: String(2000000 + at.search * 10000 + at.start + i), title: 'Site Engineer', company: `Co ${at.search}-${at.start + i}`, location: 'London', postedText: '2 hours ago' })) } : null }] },
  };
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => `<div class="show-more-less-html__markup">${siteJd} ${siteJd}</div>` });
  try {
    assert.equal(startSweep(wide).searchesTotal, 5);
    for (let i = 0; i < 80 && wide.sweep.status === 'running'; i++) await sweepStep(wide, 5000);
  } finally { globalThis.fetch = realFetch; delete globalThis.chrome; pace.scale = 1; }
  assert.equal(visited.length, 45);
  assert.equal(sweepSummary(wide).result_pages_read, 45);
  assert.deepEqual(visited.slice(0, 5).map((u) => new URL(u).searchParams.get('start') || '0'), ['0', '0', '0', '0', '0'], 'the first page of every search before the second of any');
});

await test('a sweep also searches the titles the GPT wrote into its search strings', () => {
  const p = normalizeProfile({ country: 'United Kingdom', title_exclude: ['Senior'],
    titles: { core: ['Graduate Site Engineer', 'Site Engineer', 'Assistant Quantity Surveyor'], adjacent: ['Junior Estimator', 'Senior Planner'], stretch: [] },
    boolean_strings: ['("Assistant Quantity Surveyor" OR "Junior Quantity Surveyor" OR "Assistant Cost Manager") AND (construction OR building)',
      '("Junior Planner" OR "Graduate Planner") AND ("Microsoft Project" OR "Primavera P6")',
      '("Graduate Site Engineer" OR "Senior Site Engineer") AND residential',
      'Planning Engineer AND construction'] });
  // Covered titles and excluded words are left out; skills ("Primavera P6") are not titles.
  assert.deepEqual(sweepTitleGroups(p), [['Site Engineer', 'Assistant Quantity Surveyor'], ['Junior Estimator'], [],
    ['Junior Quantity Surveyor', 'Assistant Cost Manager', 'Junior Planner', 'Graduate Planner']]);
  assert.deepEqual(sweepSearches(p).map((x) => new URL(x.url).searchParams.get('keywords')), [
    '"Site Engineer" OR "Assistant Quantity Surveyor" in United Kingdom', '"Junior Estimator" in United Kingdom',
    '"Junior Quantity Surveyor" OR "Assistant Cost Manager" OR "Junior Planner" in United Kingdom', '"Graduate Planner" in United Kingdom']);
});

// ---------- how old a listing really is ----------
await test('the age of a LinkedIn listing is read from its number, not from its label', async () => {
  const c = newClient('Fresh');
  c.profile = normalizeProfile({ country: 'United Kingdom', remote_ok: false, titles: { core: ['Site Engineer'] }, locations: ['London, United Kingdom'] });
  // Numbers from a real evening: the newest listing seen, a listing made the evening before, and
  // listings LinkedIn showed as hours old that were weeks old (at 0.4 million numbers a day, the
  // fastest LinkedIn's own dates allow, so the age worked out is never more than the real one).
  const NEWEST = 4495857294, DAY_BEFORE = 4495500000, WEEKS = 4487192180, MONTH = 4480357921, MONTHS = 4461857294;
  assert.equal(listingAgeDays(c, WEEKS), null, 'nothing to compare with yet');
  noteListingIds(c, [NEWEST, DAY_BEFORE]);
  assert.deepEqual([DAY_BEFORE, WEEKS, MONTH, MONTHS].map((id) => listingAgeDays(c, id)), [0.9, 21.7, 38.7, 85]);
  const view = (id) => `https://www.linkedin.com/jobs/view/${id}/`;
  const old = { url: view(WEEKS), title: 'Site Engineer', location: 'London', postedText: '2 hours ago', postedHours: 2 };
  assert.equal(applyListingAge(c, old), true);
  assert.deepEqual([old.listedDays, old.postedHours], [21.7, 521]);
  assert.ok(prescreen(old, c.profile).reasons.some((r) => /Stale: posted 22d ago/.test(r.text)));
  const fresh = { url: view(DAY_BEFORE), postedText: '1 hour ago', postedHours: 1 };
  assert.equal(applyListingAge(c, fresh), false);
  assert.deepEqual([fresh.listedDays, fresh.postedHours], [undefined, 1]);
  assert.equal(applyListingAge(c, { url: 'https://boards.greenhouse.io/acme/jobs/1', postedText: '2 hours ago', postedHours: 2 }), false, 'only LinkedIn listings are numbered this way');
  // After two days of sweeps the tool uses its own measure of how fast the numbers grow, over the
  // longest stretch it has (a single quiet day would make every listing look older than it is).
  const t0 = Date.UTC(2026, 10, 25), slow = {};
  noteListingIds(slow, [108.2e6], t0);
  noteListingIds(slow, [108.4e6], t0 + 864e5);
  assert.equal(listingAgeDays(slow, 108.0e6), 1, 'one day on record: still 0.4 million a day');
  noteListingIds(slow, [109e6], t0 + 4 * 864e5);
  assert.equal(listingAgeDays(slow, 108.6e6), 2, '0.8 million over four days: 0.2 million a day');
  noteListingIds(slow, [109.1e6], t0 + 4 * 864e5 + 36e5);
  assert.equal(slow.idSeen.length, 3, 'one mark every few hours at most');

  // In a sweep: results whose listing is days old are dropped whatever their label says, and a job
  // already waiting that turns out to be an old listing is marked and scored again.
  pace.scale = 0;
  const waiting = { id: 'w1', jid: 'J1', url: view(MONTH), title: 'Site Engineer', company: 'Old Co', location: 'London', postedText: '3 hours ago', postedHours: 3,
    description: siteJd + ' ' + siteJd, details: '', applicants: '', capturedAt: Date.now(), status: 'captured' };
  waiting.screen = screenJob(waiting, c);
  const before = waiting.screen.score;
  c.jobs.push(waiting);
  c.seq = 2;
  const cards = [[NEWEST, '1 hour ago'], [WEEKS, '2 hours ago'], [4450276872, '9 hours ago']].map(([id, postedText], i) => ({ id: String(id), title: 'Site Engineer', company: 'Co' + i, location: 'London', postedText }));
  const listeners = new Set();
  globalThis.chrome = {
    tabs: { create: async () => ({ id: 7 }), get: async () => ({ id: 7 }), remove: async () => {},
      update: async () => { queueMicrotask(() => [...listeners].forEach((l) => l(7, { status: 'complete' }))); },
      onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) } },
    scripting: { executeScript: async ({ func }) => [{ result: func.name === 'extractCards' ? { cards, signedOut: false, place: 'United Kingdom' } : null }] },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => `<div class="show-more-less-html__markup">${siteJd} ${siteJd}</div>` });
  try {
    startSweep(c);
    for (let i = 0; i < 10 && c.sweep.status === 'running'; i++) await sweepStep(c, 5000);
  } finally { globalThis.fetch = realFetch; delete globalThis.chrome; pace.scale = 1; }
  const summary = sweepSummary(c);
  assert.deepEqual([summary.status, summary.results_seen, summary.added_to_queue, summary.listings_older_than_their_label], ['done', 3, 1, 2]);
  assert.equal(c.jobs.at(-1).url, view(NEWEST));
  assert.deepEqual([waiting.listedDays, waiting.postedHours], [38.7, 929]);
  assert.ok(waiting.screen.score < before && waiting.screen.reasons.some((r) => /Stale: posted 39d ago/.test(r.text)), 'the waiting job is scored again as the old listing it is');
  assert.match(vetPrompt(c, [waiting], null), /Posted: 3 hours ago \(LinkedIn's label\. By its listing number, this listing was created about 39 days ago\)/);
  assert.equal(snapshot({ clients: [c] })[0].jobs[0].listing_created_days_ago, 38.7);
  // With a GPT whose own rule is "nothing older than 24 hours", that rule now fires on it.
  const strict = normalizeModel({ scoring_model: { factors: [{ name: 'Title', weight: 100, levels: [{ label: 'target', percent: 100, when: 'core_title' }] }],
    hard_blockers: [{ label: 'vacancy older than 24 hours', when: 'posted_over_hours:24' }] } });
  assert.deepEqual(gptScore(waiting, strict, c.profile).blocked, ['vacancy older than 24 hours']);
  assert.deepEqual(gptScore(c.jobs.at(-1), strict, c.profile).blocked, []);
});

// ---------- vacancies re-listed under a new number, and jobs that wait ----------
await test('one vacancy is recognised under different listings and spellings', () => {
  const k = (company, title, location) => vacancyKey({ company, title, location });
  assert.equal(k('Costain Group PLC', 'Site Engineer', 'Greater Manchester (On-site)'), k('Costain', 'Site Engineer', 'Manchester Area, United Kingdom'));
  assert.equal(k('WSP in the UK & Ireland', 'Assistant Project Manager (PMO)', 'Cardiff (Hybrid)'), k('WSP', 'Assistant Project Manager (PMO)', 'Cardiff'));
  assert.equal(k('City Firm', 'Site Engineer', 'City Of London'), k('City Firm', 'Site Engineer', 'London'));
  assert.notEqual(k('Tilbury Douglas', 'Site Engineer (13572)', 'Birmingham'), k('Tilbury Douglas', 'Site Engineer (12639)', 'Birmingham'), 'a reference number keeps two vacancies apart');
  assert.notEqual(k('Kier Group', 'Site Engineer', 'Twyford'), k('Kier Group', 'Site Engineer', 'Leeds'));
  assert.equal(k('', 'Site Engineer', 'Leeds'), '', 'no employer, no key');
  // A job already in the list is not captured again under another listing or another spelling of its place.
  const had = [{ id: 'a', url: 'https://www.linkedin.com/jobs/view/1/', title: 'Site Engineer', company: 'Costain Group PLC', location: 'Greater Manchester (On-site)' }];
  assert.ok(findDuplicate({ id: 'b', url: 'https://www.linkedin.com/jobs/view/2/', title: 'Site Engineer', company: 'Costain', location: 'Manchester Area, United Kingdom' }, had));
  assert.ok(!findDuplicate({ id: 'b', url: 'https://www.linkedin.com/jobs/view/2/', title: 'Site Engineer', company: 'Costain', location: 'Leeds' }, had));
});

await test('dates the GPT found for the original advert are read from its verdicts', () => {
  const at = Date.UTC(2026, 10, 28, 2, 0);
  const d = (text) => { const ms = advertisedSince(text, at); return ms == null ? null : new Date(ms).toISOString().slice(0, 10); };
  assert.equal(d('Meets 7 of 8 requirements. However, the original listing was published on 25 November, approximately three days ago, outside the 24 hour window.'), '2026-11-25');
  assert.equal(d('The matching vacancy was advertised on 12 November 2026, despite LinkedIn reporting 2 hours ago.'), '2026-11-12');
  assert.equal(d('The official employer ATS shows a posting date of 26 November 2026, outside the permitted window.'), '2026-11-26');
  assert.equal(d('An identical advertisement was indexed three weeks ago.'), '2026-11-07');
  assert.equal(d('An identical hospital vacancy was indexed approximately two weeks ago.'), '2026-11-14');
  assert.equal(d('The careers page confirms an active vacancy closing 30 December.'), null, 'a closing date is not an advert date');
  assert.equal(d('A previous advertisement for this position had an October 2026 deadline.'), null, 'no day, no date');
  assert.equal(d('LinkedIn reports 6 hours ago with fewer than 25 applicants.'), null);
  assert.equal(d('The programme starts on 1 September 2027.'), null);
});

await test('a vacancy seen more than a day ago is old, whatever listing it comes back under', () => {
  const now = Date.UTC(2026, 10, 29, 9), H = 36e5;
  const make = () => { const c = newClient('Memory'); c.profile = civil; noteListingIds(c, [4500000000], now); return c; };
  const before = { title: 'Graduate Quantity Surveyor', company: 'Board Ltd', location: 'Kilmarnock (On-site)' };
  const today = { title: 'Graduate Quantity Surveyor', company: 'Board', location: 'Kilmarnock', url: 'https://www.linkedin.com/jobs/view/4499990000/', postedText: '2 hours ago' };
  // Seen yesterday morning under another listing; back today under a brand-new one labelled "2 hours ago".
  let c = make();
  remember(c, before, 4499800000, now - 26.4 * H);
  let age = trueAge(c, today, now);
  assert.deepEqual([age.from, Math.round(age.hours), isOld(age)], ['seen', 26, true]);
  assert.equal(age.note, 'this tool saw the same vacancy before, under an older LinkedIn listing: it has been on LinkedIn for at least 26 hours');
  assert.equal(age.short, 're-listed: at least 26 hours old');
  // Seen six hours ago: still within the day, so still fresh. Labelled "10 hours ago" when seen: 16 hours.
  c = make();
  remember(c, before, 4499900000, now - 6 * H);
  assert.equal(isOld(trueAge(c, today, now)), false);
  c = make();
  remember(c, { ...before, postedText: '10 hours ago' }, 4499900000, now - 6 * H);
  assert.deepEqual([Math.round(trueAge(c, today, now).hours), isOld(trueAge(c, today, now))], [16, false]);
  // The same listing seen again a little later: LinkedIn's rounding to the hour is not news.
  c = make();
  const same = { ...today, url: 'https://www.linkedin.com/jobs/view/4499950000/' };
  remember(c, { ...before, postedText: '5 hours ago' }, 4499950000, now - 0.3 * H);
  remember(c, { ...before, postedText: '6 hours ago' }, 4499950000, now);
  assert.deepEqual([trueAge(c, { ...same, postedText: '5 hours ago', capturedAt: now - 0.3 * H }, now).from, trueAge(c, { ...same, postedText: '5 hours ago', capturedAt: now - 0.3 * H }, now).note], ['label', '']);
  // Labelled "20 hours ago" when seen six hours ago: on LinkedIn for at least 26 hours, so old.
  c = make();
  remember(c, { ...before, postedText: '20 hours ago' }, 4499900000, now - 6 * H);
  assert.equal(isOld(trueAge(c, today, now)), true);
  // Seen an hour ago, but under a listing whose number shows it is weeks old: old too.
  c = make();
  remember(c, before, 4492000000, now - H);
  age = trueAge(c, today, now);
  assert.deepEqual([age.from, isOld(age), age.note], ['seen', true, 'an older LinkedIn listing of the same vacancy was created about 20 days ago']);
  // The same title from the same employer in another town is another vacancy.
  c = make();
  remember(c, { ...before, location: 'Glasgow' }, 4499800000, now - 26 * H);
  assert.equal(isOld(trueAge(c, today, now)), false);
  // The memory forgets what it has not seen for three weeks.
  c = make();
  remember(c, before, 4499800000, now - 30 * 24 * H);
  remember(c, { ...before, title: 'Estimator' }, 4499800001, now - 2 * 24 * H);
  pruneMemory(c, now);
  assert.deepEqual(Object.keys(c.vacancies), ['board|estimator|kilmarnock']);
});

await test('a date the GPT gave in a verdict catches the vacancy when it comes back', () => {
  const c = newClient('Dates');
  c.profile = civil;
  const when = new Date(Date.now() - 10 * 864e5);
  const said = `${when.getUTCDate()} ${when.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })} ${when.getUTCFullYear()}`;
  const job = { id: 'v1', jid: 'J1', title: 'Estimator', company: 'Alliance Co', location: 'Peterborough', url: 'https://www.linkedin.com/jobs/view/4495329251/', postedText: '2 hours ago',
    capturedAt: Date.now(), status: 'sent', description: siteJd + ' ' + siteJd };
  c.jobs.push(job);
  applyParts(c, { vet: [{ id: 'J1', verdict: 'skip', fit_score: 75, reason: `Meets 5 of 6. However, the matching vacancy was advertised on ${said}, despite LinkedIn reporting 2 hours ago.` }] });
  assert.equal(new Date(recall(c, job).g * 6e4).toISOString().slice(0, 10), when.toISOString().slice(0, 10));
  const back = { title: 'Estimator', company: 'Alliance', location: 'Peterborough', url: 'https://www.linkedin.com/jobs/view/4499999999/', postedText: '1 hour ago' };
  const age = trueAge(c, back);
  assert.deepEqual([age.from, isOld(age)], ['gpt', true]);
  assert.match(age.note, /^the client's GPT found it advertised on \d{1,2} [A-Z][a-z]{2}$/);
});

await test('a job waiting for a verdict keeps getting older', () => {
  const c = newClient('Clock');
  c.profile = civil;
  c.model = normalizeModel({ scoring_model: { factors: [{ name: 'Title', weight: 100, levels: [{ label: 'target', percent: 100, when: 'core_title' }] }],
    hard_blockers: [{ label: 'vacancy older than 24 hours', when: 'posted_over_hours:24' }] } });
  const now = Date.now(), H = 36e5;
  const j = { id: 'a1', jid: 'J1', title: 'Site Engineer', company: 'Co', location: 'London', postedText: '3 hours ago', postedHours: 3, url: 'https://x.com/a1',
    description: siteJd + ' ' + siteJd, capturedAt: now - 20 * H, status: 'captured' };
  j.screen = screenJob(j, c);
  c.jobs.push(j);
  assert.equal(ageWaiting(c, now), false, 'older, but nothing the GPT would see differently yet');
  assert.equal(j.postedHours, 23);
  assert.equal(ageWaiting(c, now + 2 * H), true);
  assert.deepEqual([j.postedHours, j.screen.verdict, j.screen.gpt.blocked], [25, 'skip', true]);
  assert.match(vetPrompt(c, [j], null), /Posted: 3 hours ago \(LinkedIn's label when this tool found it 20 hours ago\)/);
  // A sweep does not spend requests repairing a waiting job that has become too old.
  const stale = { ...j, id: 'a2', jid: 'J2', company: 'Old Co', url: 'https://www.linkedin.com/jobs/view/4400000001/', description: '', capturedAt: now - 50 * H };
  const fresh = { ...j, id: 'a3', jid: 'J3', company: 'New Co', url: 'https://www.linkedin.com/jobs/view/4400000002/', description: '', capturedAt: now - H };
  delete stale.postedBase; delete fresh.postedBase;
  c.jobs.push(stale, fresh);
  assert.deepEqual(startSweep(c).repair, ['a3']);
  assert.deepEqual([stale.screen.verdict, fresh.screen.verdict], ['skip', 'vet']);
  assert.equal(snapshot({ clients: [c] })[0].jobs.find((x) => x.jid === 'J2').postedHours, 53);
});

await test('a sweep drops a vacancy it saw yesterday under another listing', async () => {
  pace.scale = 0;
  const c = newClient('Repeat');
  c.profile = civil;
  noteListingIds(c, [4495857294]);
  // Yesterday's sweep saw this one and did not take it (too many others ranked above it).
  remember(c, { title: 'Site Engineer', company: 'Repost Ltd', location: 'London' }, 4495800000, Date.now() - 26 * 36e5);
  const cards = [{ id: '4495857000', title: 'Site Engineer', company: 'Repost', location: 'London', postedText: '1 hour ago' },
    { id: '4495857100', title: 'Site Engineer', company: 'Fresh Co', location: 'London', postedText: '1 hour ago' }];
  const listeners = new Set();
  globalThis.chrome = {
    tabs: { create: async () => ({ id: 7 }), get: async () => ({ id: 7 }), remove: async () => {},
      update: async () => { queueMicrotask(() => [...listeners].forEach((l) => l(7, { status: 'complete' }))); },
      onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) } },
    scripting: { executeScript: async ({ func }) => [{ result: func.name === 'extractCards' ? { cards, signedOut: false, place: 'United Kingdom' } : null }] },
  };
  const realFetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async () => { reads++; return { ok: true, status: 200, text: async () => `<div class="show-more-less-html__markup">${siteJd} ${siteJd}</div>` }; };
  try {
    startSweep(c);
    for (let i = 0; i < 10 && c.sweep.status === 'running'; i++) await sweepStep(c, 5000);
  } finally { globalThis.fetch = realFetch; delete globalThis.chrome; pace.scale = 1; }
  const summary = sweepSummary(c);
  assert.deepEqual([summary.status, summary.results_seen, summary.added_to_queue, summary.vacancies_seen_more_than_a_day_before, summary.vacancies_remembered], ['done', 2, 1, 1, 2]);
  assert.equal(reads, 1, 'the re-listed one costs no description request');
  assert.equal(c.jobs[0].company, 'Fresh Co');
  assert.equal(recall(c, { title: 'Site Engineer', company: 'Repost', location: 'London' }).i, 4495800000, 'the oldest listing number is kept');
});

console.log(`\n${n} test groups passed`);
