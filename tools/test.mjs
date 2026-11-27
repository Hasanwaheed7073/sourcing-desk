// Logic tests for the extension's pure modules. Run: node tools/test.mjs
import assert from 'node:assert/strict';
import { normalizeProfile, extractJson, classify } from '../extension/lib/profile.js';
import { prescreen, parsePosted, canonicalUrl, findDuplicate } from '../extension/lib/score.js';
import { buildPlaybook, searchStats } from '../extension/lib/playbook.js';
import { intakePrompt, vetPrompt, refinePrompt, brainBrief } from '../extension/lib/prompts.js';
import { newClient } from '../extension/lib/store.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok  ' + name); };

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
test('extractJson reads a fenced block with trailing commas', () => {
  const data = extractJson(reply);
  assert.equal(data.client_name, 'Dana Reyes');
  profile = normalizeProfile(classify(data).profile);
  assert.deepEqual(profile.titles.core, ['Senior Product Manager', 'Product Manager']);
  assert.equal(profile.locations[1].name, 'Dallas, TX');
  assert.equal(profile.market_intel.niche_boards[1].url, '', 'non-http urls are dropped');
  assert.equal(profile.country, 'United States');
});

test('extractJson handles prose-wrapped arrays and smart quotes', () => {
  const v = extractJson('Sure! [ {“id”: “J1”, “verdict”: “apply”, "fit_score": 82} ] done');
  assert.equal(classify(v).vet[0].id, 'J1');
  assert.throws(() => extractJson('no json here'));
});

test('classify separates brain commands', () => {
  const c = classify({ profile: { titles: { core: ['X'] } }, add_searches: [{ label: 'a', kind: 'boolean', text: 'x' }] });
  assert.ok(c.profile && c.searches.length === 1 && !c.vet);
});

test('parsePosted', () => {
  assert.equal(parsePosted('3 hours ago'), 3);
  assert.equal(parsePosted('Reposted 2 days ago'), 48);
  assert.equal(parsePosted('Just posted'), 1);
  assert.equal(parsePosted('1 week ago'), 168);
  assert.equal(parsePosted(''), null);
  assert.equal(parsePosted('2026-11-26T12:00:00Z', Date.parse('2026-11-27T00:00:00Z')), 12);
});

test('canonicalUrl and duplicates', () => {
  assert.equal(canonicalUrl('https://www.linkedin.com/jobs/search/?currentJobId=4123&keywords=pm'), 'https://www.linkedin.com/jobs/view/4123/');
  assert.equal(canonicalUrl('https://www.linkedin.com/jobs/view/senior-pm-at-acme-4123?trk=x'), 'https://www.linkedin.com/jobs/view/4123/');
  assert.equal(canonicalUrl('https://boards.greenhouse.io/acme/jobs/1?gh_src=abc#app'), 'https://boards.greenhouse.io/acme/jobs/1');
  const jobs = [{ id: 'a', url: 'https://x.com/1', title: 'Sr. Product Manager', company: 'Acme' }];
  assert.ok(findDuplicate({ id: 'b', url: 'https://y.com/9', title: 'Senior Product Manager', company: 'ACME' }, jobs));
  assert.ok(!findDuplicate({ id: 'b', url: 'https://y.com/9', title: 'Designer', company: 'Acme' }, jobs));
});

test('prescreen ranks a strong match above a poor one', () => {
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

test('playbook builds valid, uniquely-identified searches', () => {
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

test('prompts and stats', () => {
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

console.log(`\n${n} test groups passed`);
