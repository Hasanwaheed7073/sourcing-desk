// End-to-end test against a running connector (start it first: npm run dev).
// Plays both sides: the extension (POST /sync) and the brain (official MCP SDK client).
//   node test.mjs [baseUrl] [token]
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { snapshot } from '../extension/lib/sync.js';
import { normalizeProfile } from '../extension/lib/profile.js';
import { newClient } from '../extension/lib/store.js';
import { normalizeModel } from '../extension/lib/gptmodel.js';

const base = process.argv[2] || 'http://127.0.0.1:8787';
const token = process.argv[3] || 'local-dev-token';
const auth = { authorization: 'Bearer ' + token };
const sync = async (body, headers = auth) => fetch(base + '/sync', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

// --- a realistic extension state ---
const c = newClient('Dana Reyes');
c.profile = normalizeProfile({ headline: 'B2B SaaS PM', seniority: 'Senior', years_experience: 8,
  titles: { core: ['Senior Product Manager'], adjacent: ['Product Owner'] }, locations: [{ name: 'Austin, TX', mode: 'hybrid' }], skills: { must: ['SQL'] } });
c.jobs.push({ id: 'j1', jid: 'J1', title: 'Senior Product Manager', company: 'Acme', location: 'Austin, TX', url: 'https://example.com/1', postedText: '2 hours ago', postedHours: 2,
  description: 'Own the roadmap. SQL required.', capturedAt: Date.now(), status: 'captured', screen: { score: 85, verdict: 'vet', reasons: [{ sign: '+', text: 'Core title match' }] } });
// How this client's own GPT scores, as the extension stores it after the scoring questions.
c.model = normalizeModel({ thresholds: { apply: 75, maybe: 60 }, factors: [
  { name: 'Role fit', weight: 60, looks_at: 'title', default_percent: 10, levels: [{ label: 'target role', percent: 100, when: 'core_title' }] },
  { name: 'Skills', weight: 40, type: 'count', match: ['sql', 'roadmap'] }], hard_blockers: [{ label: 'no sponsorship', when: 'sponsorship_refused' }] });
const S = { clients: [c] };

// --- auth ---
assert.equal((await sync({}, {})).status, 401, 'no token must be rejected');
assert.equal((await sync({}, { authorization: 'Bearer wrong' })).status, 401, 'wrong token must be rejected');
assert.equal((await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
console.log('ok  auth is enforced');

// --- extension pushes ---
// Clear anything left in the inbox by an earlier run.
const stale = (await (await sync({})).json()).inbox.map((m) => m.id);
let r = await (await sync({ clients: snapshot(S), ack: stale })).json();
assert.deepEqual(r.inbox, []);
console.log('ok  snapshot pushed');

// --- brain connects with the official SDK ---
const client = new Client({ name: 'connector-test', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: auth } }));
assert.match(client.getInstructions() || '', /brain of a reverse-recruiting operation/);
const { tools } = await client.listTools();
assert.equal(tools.length, 11);
console.log('ok  MCP handshake, ' + tools.length + ' tools: ' + tools.map((t) => t.name).join(', '));

const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  return res.isError ? { error: text } : JSON.parse(text);
};

const list = await call('list_clients');
assert.equal(list.clients[0].name, 'Dana Reyes');
assert.equal(list.clients[0].today.waiting_for_vetting, 1);

const full = await call('get_client', { client: 'dana' });
assert.equal(full.profile.titles.core[0], 'Senior Product Manager');
assert.ok(full.searches.length > 5 && 'run_today' in full.searches[0]);
assert.deepEqual(full.gpt_scoring_model.thresholds, { apply: 75, maybe: 60 }, 'the brain sees how the client\'s GPT scores');
assert.deepEqual(full.gpt_scoring_model.factors.map((f) => [f.name, f.weight]), [['Role fit', 60], ['Skills', 40]]);
assert.equal(full.gpt_scoring_model.hard_blockers[0].when, 'sponsorship_refused');

const jobs = await call('list_jobs', { client: c.id, status: 'to_vet' });
assert.equal(jobs.count, 1);
assert.ok(!('description' in jobs.jobs[0]), 'list_jobs omits descriptions');
const detail = await call('get_jobs', { client: c.id, job_ids: ['j1'] });
assert.match(detail.jobs[0].description, /roadmap/);
assert.equal(detail.client_rules.gpt_scoring_model.factors.length, 2, 'the scoring model travels with the jobs to vet');
assert.match((await call('get_client', { client: 'nobody' })).error, /No single client matches/);
assert.match((await call('update_profile', { client: c.id, profile: { headline: 'x' } })).error, /full profile/);
console.log('ok  read tools and input checks');

assert.ok((await call('set_directive', { client: c.id, text: 'Run the Austin ATS X-ray next.' })).queued);
assert.ok((await call('add_searches', { client: c.id, searches: [{ label: 'Payments angle', kind: 'linkedin_ai', text: 'PM payments Austin past 24 hours' }] })).queued);
assert.ok((await call('set_job_verdicts', { client: c.id, results: [{ id: 'J1', verdict: 'apply', fit_score: 90, reason: 'Strong match' }] })).queued);
assert.ok((await call('add_jobs', { client: c.id, jobs: [{ url: 'https://example.com/2', title: 'Product Owner', company: 'Beta', location: 'Austin, TX', posted: '1 hour ago' }] })).queued);
await client.close();

// --- extension pulls the inbox, then acknowledges ---
r = await (await sync({})).json();
assert.deepEqual(r.inbox.map((m) => m.type), ['directive', 'searches', 'verdicts', 'jobs'], 'commands arrive in order');
assert.ok(r.inbox.every((m) => m.clientId === c.id));
r = await (await sync({ ack: r.inbox.map((m) => m.id) })).json();
assert.deepEqual(r.inbox, []);
console.log('ok  brain commands queued in order, delivered, and cleared on ack');

// --- removing a client in the extension removes it from the server ---
await sync({ clients: [] });
const after = new Client({ name: 'connector-test', version: '1.0.0' });
await after.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: auth } }));
const empty = JSON.parse((await after.callTool({ name: 'list_clients', arguments: {} })).content[0].text);
assert.equal(empty.clients.length, 0);
await after.close();
console.log('ok  deleted clients are removed\n\nconnector test passed');
