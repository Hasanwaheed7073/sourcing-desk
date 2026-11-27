import { VETTING_METHOD } from '../../extension/lib/vetting.js';

// Sourcing Desk connector: a remote MCP server (streamable HTTP, stateless) that lets a
// brain model such as Meta's Muse read each client's search and direct it.
//
//   extension  --POST /sync-->  snapshots of every client   (extension is the only writer)
//   brain      --POST /mcp -->  read tools + write tools    (writes land in an inbox)
//   extension  <--/sync reply-- inbox commands, applied locally, then acknowledged
//
// Keeping one writer per side means the two can never overwrite each other.
import { DurableObject } from 'cloudflare:workers';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'sourcing-desk', title: 'Sourcing Desk', version: '0.2.0' };
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...CORS } });

const INSTRUCTIONS = `You are the brain of a reverse-recruiting operation. The user sources jobs for several clients; the goal per client is their daily target of roles posted in the last 24 hours that the client can apply to now and realistically interview for.
Start with list_clients, then get_client for the one being worked on. Use the numbers (which searches were run, what they yielded, what vetting approved or rejected) to decide where to look next.
Each client also has their own GPT that vets roles against their résumé. When get_client returns a gpt_scoring_model, that is how that GPT scores: weighted factors, hard blockers, caps and the scores from which it says apply or maybe. Score jobs with it so your verdicts agree with the GPT's. In job lists, prescreen.score is then the extension's prediction of that GPT's score.
Write tools do not change data instantly: they queue a change that the user's browser extension applies within about a minute while its panel is open. Tell the user that when you use one.
update_profile needs the FULL profile object in the same shape get_client returns, not a partial patch.`;

const clientArg = { type: 'string', description: 'Client id or name, as returned by list_clients' };
const TOOLS = [
  { name: 'list_clients', description: 'List every client with today\'s progress against their daily target.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'get_client', description: 'Full picture of one client: search profile, today\'s numbers, every search with whether it ran today and what it has yielded, the current directive, and recent job outcomes.',
    inputSchema: { type: 'object', properties: { client: clientArg }, required: ['client'] }, annotations: { readOnlyHint: true } },
  { name: 'list_jobs', description: 'Captured jobs for a client, without descriptions. Filter by status and by how many days back.',
    inputSchema: { type: 'object', properties: { client: clientArg,
      status: { type: 'string', enum: ['to_vet', 'approved', 'maybe', 'rejected', 'all'], description: 'Default all' },
      days: { type: 'number', description: 'How many days back, default 2' } }, required: ['client'] }, annotations: { readOnlyHint: true } },
  { name: 'get_jobs', description: 'Full details including the job description for specific jobs, by job id (e.g. J12). Use before vetting.',
    inputSchema: { type: 'object', properties: { client: clientArg, job_ids: { type: 'array', items: { type: 'string' } } }, required: ['client', 'job_ids'] }, annotations: { readOnlyHint: true } },
  { name: 'update_profile', description: 'Replace the client\'s search profile. Pass the FULL profile object (same shape as get_client returns). The extension rebuilds all searches from it.',
    inputSchema: { type: 'object', properties: { client: clientArg, profile: { type: 'object' } }, required: ['client', 'profile'] } },
  { name: 'add_searches', description: 'Add new search angles to the client\'s list in the extension.',
    inputSchema: { type: 'object', properties: { client: clientArg, searches: { type: 'array', items: { type: 'object', properties: {
      label: { type: 'string' },
      kind: { type: 'string', enum: ['linkedin_ai', 'boolean', 'url'], description: 'linkedin_ai: natural-language prompt for LinkedIn AI job search. boolean: a boolean string. url: a ready https search link.' },
      text: { type: 'string', description: 'The prompt, boolean string, or https URL' },
      why: { type: 'string' } }, required: ['label', 'kind', 'text'] } } }, required: ['client', 'searches'] } },
  { name: 'add_jobs', description: 'Put jobs you found yourself into the client\'s vetting queue. The extension pre-screens and de-duplicates them.',
    inputSchema: { type: 'object', properties: { client: clientArg, jobs: { type: 'array', items: { type: 'object', properties: {
      url: { type: 'string' }, title: { type: 'string' }, company: { type: 'string' }, location: { type: 'string' },
      posted: { type: 'string', description: 'e.g. "3 hours ago" or an ISO date' }, description: { type: 'string' } }, required: ['url', 'title'] } } }, required: ['client', 'jobs'] } },
  { name: 'run_sweep', description: 'Find fresh jobs for a client. The extension runs the last-24-hours title searches for that client on LinkedIn inside the signed-in Chrome of the user, opens every role that passes the title screen, and puts it in the vetting queue with its full description. Use this instead of searching the web yourself: you cannot reach LinkedIn, the extension can. It takes about 3 to 6 minutes. Afterwards check get_client (field "sweep", status "done") at most once a minute, then list_jobs with status to_vet, read them with get_jobs, vet each against the vetting_rubric in the profile and deal_breakers, and record the results with set_job_verdicts.',
    inputSchema: { type: 'object', properties: { client: clientArg }, required: ['client'] } },
  { name: 'reload_extension', description: 'Make the browser extension reload its own code from disk. Only use when the user says the extension was updated and asks for a reload.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'set_job_verdicts', description: 'Record vetting verdicts for captured jobs.',
    inputSchema: { type: 'object', properties: { client: clientArg, results: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string', description: 'Job id, e.g. J12' }, verdict: { type: 'string', enum: ['apply', 'maybe', 'skip'] },
      fit_score: { type: 'number' }, interview_odds: { type: 'string', enum: ['high', 'medium', 'low'] },
      reason: { type: 'string' }, resume_angle: { type: 'string' }, risks: { type: 'string' } }, required: ['id', 'verdict'] } } }, required: ['client', 'results'] } },
  { name: 'set_directive', description: 'Show the user a short instruction at the top of the extension for this client: what to do next and why. Replaces the previous directive.',
    inputSchema: { type: 'object', properties: { client: clientArg, text: { type: 'string' } }, required: ['client', 'text'] } },
];

function authorized(request, env) {
  const expected = env.AUTH_TOKEN || '';
  const given = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (pathname === '/' || pathname === '/health') return json({ ok: true, server: SERVER_INFO.name, configured: !!env.AUTH_TOKEN });
    if (pathname !== '/mcp' && pathname !== '/sync') return json({ error: 'not found' }, 404);
    if (!env.AUTH_TOKEN) return json({ error: 'AUTH_TOKEN secret is not set on the server' }, 500);
    if (!authorized(request, env)) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer', ...CORS } });
    return env.DESK.get(env.DESK.idFromName('main')).fetch(request);
  },
};

export class Desk extends DurableObject {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', ...CORS } });
    let body;
    try { body = await request.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    return pathname === '/sync' ? this.sync(body) : this.mcp(body);
  }

  // ----- extension side -----
  async sync(body) {
    const store = this.ctx.storage;
    for (const id of Array.isArray(body.ack) ? body.ack : []) await store.delete('inbox:' + String(id));
    if (Array.isArray(body.clients)) {
      const keep = new Set();
      for (const c of body.clients) {
        if (!c || !c.id) continue;
        keep.add('client:' + c.id);
        await store.put('client:' + c.id, c);
      }
      for (const key of (await store.list({ prefix: 'client:' })).keys()) if (!keep.has(key)) await store.delete(key);
      await store.put('meta', { lastPush: Date.now() });
    }
    await store.put('contact', Date.now());
    if (body.version) await store.put('version', String(body.version).slice(0, 20));
    const inbox = [...(await store.list({ prefix: 'inbox:' })).values()];
    return json({ ok: true, inbox });
  }

  // ----- brain side: MCP over streamable HTTP, JSON responses, no sessions -----
  async mcp(body) {
    const batch = Array.isArray(body);
    const replies = [];
    for (const msg of batch ? body : [body]) {
      if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        if (msg && msg.id !== undefined && msg.method === undefined) continue; // a response from the client, nothing to do
        replies.push({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
        continue;
      }
      if (msg.id === undefined || msg.id === null) continue; // notification
      try {
        replies.push({ jsonrpc: '2.0', id: msg.id, result: await this.handle(msg.method, msg.params || {}) });
      } catch (e) {
        replies.push({ jsonrpc: '2.0', id: msg.id, error: { code: e.code || -32603, message: e.message || 'Internal error' } });
      }
    }
    if (!replies.length) return new Response(null, { status: 202, headers: CORS });
    return json(batch ? replies : replies[0]);
  }

  async handle(method, params) {
    if (method === 'initialize') {
      const asked = params.protocolVersion;
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools: TOOLS };
    if (method === 'tools/call') {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) throw Object.assign(new Error('Unknown tool: ' + params.name), { code: -32602 });
      try {
        const out = await this.call(params.name, params.arguments || {});
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    }
    throw Object.assign(new Error('Method not found: ' + method), { code: -32601 });
  }

  async clients() { return [...(await this.ctx.storage.list({ prefix: 'client:' })).values()]; }

  async find(ref) {
    const all = await this.clients();
    const r = String(ref || '').trim().toLowerCase();
    const hit = all.find((c) => c.id.toLowerCase() === r) || all.find((c) => c.name.toLowerCase() === r);
    if (hit) return hit;
    const partial = r ? all.filter((c) => c.name.toLowerCase().includes(r)) : [];
    if (partial.length === 1) return partial[0];
    throw new Error(all.length
      ? `No single client matches "${ref}". Clients: ${all.map((c) => `${c.name} (${c.id})`).join(', ')}`
      : 'No clients have been synced yet. Ask the user to open the Sourcing Desk extension and press Sync now.');
  }

  async queue(client, type, payload) {
    const id = Date.now().toString(36).padStart(9, '0') + '-' + Math.random().toString(36).slice(2, 8);
    await this.ctx.storage.put('inbox:' + id, { id, clientId: client.id, type, payload, at: Date.now() });
    return { queued: true, client: client.name, note: 'The extension applies this within about a minute while its panel is open. Read tools show it after the next sync.' };
  }

  async call(name, a) {
    if (name === 'list_clients') {
      const meta = await this.ctx.storage.get('meta');
      const contact = await this.ctx.storage.get('contact');
      const waiting = (await this.ctx.storage.list({ prefix: 'inbox:' })).size;
      return {
        last_synced: meta?.lastPush ? new Date(meta.lastPush).toISOString() : null,
        extension_last_seen: contact ? new Date(contact).toISOString() : null,
        extension_online: !!contact && Date.now() - contact < 5 * 60000,
        changes_waiting_for_extension: waiting,
        extension_version: (await this.ctx.storage.get('version')) || 'older than 0.3.0',
        clients: (await this.clients()).map((c) => ({ id: c.id, name: c.name, daily_target: c.dailyTarget, has_profile: !!c.profile, headline: c.profile?.headline || '', today: c.today })),
      };
    }
    if (name === 'reload_extension') {
      const first = (await this.clients())[0];
      if (!first) throw new Error('No clients have been synced yet, so there is nothing to deliver the reload through.');
      await this.queue(first, 'reload', {});
      return { queued: true, note: 'The extension reloads itself from disk at its next sync (within about a minute) unless a sweep is running. Check extension_version with list_clients afterwards.' };
    }
    const c = await this.find(a.client);
    const slim = ({ description, ...j }) => j;
    switch (name) {
      case 'get_client': {
        const recent = (statuses) => c.jobs.filter((j) => statuses.includes(j.status)).slice(0, 25)
          .map((j) => ({ id: j.jid, title: j.title, company: j.company, location: j.location, reason: j.vet?.reason || '' }));
        return { id: c.id, name: c.name, daily_target: c.dailyTarget, today: c.today, directive: c.directive || null, sweep: c.sweep || null, profile: c.profile,
          gpt_scoring_model: c.scoring_model || null, gpt_scoring_accuracy: c.scoring_accuracy || null,
          searches: c.searches, recent: { approved: recent(['approved', 'applied']), maybe: recent(['maybe']), rejected: recent(['rejected']) } };
      }
      case 'list_jobs': {
        const since = Date.now() - (Number(a.days) > 0 ? Number(a.days) : 2) * 864e5;
        const want = { to_vet: ['captured', 'sent'], approved: ['approved', 'applied'], maybe: ['maybe'], rejected: ['rejected'] }[a.status];
        const jobs = c.jobs.filter((j) => j.capturedAt >= since && (!want || want.includes(j.status))).map(slim);
        return { client: c.name, count: jobs.length, jobs };
      }
      case 'get_jobs': {
        const ids = (a.job_ids || []).map((x) => String(x).toLowerCase());
        const jobs = c.jobs.filter((j) => ids.includes(j.jid.toLowerCase()));
        if (!jobs.length) throw new Error('No jobs with those ids. Use list_jobs to see valid ids.');
        return { client: c.name, how_to_vet: VETTING_METHOD,
          client_rules: { deal_breakers: c.profile?.deal_breakers || [], vetting_rubric: c.profile?.vetting_rubric || [], gpt_scoring_model: c.scoring_model || null },
          note: 'Vet every job with how_to_vet first, then the client rules. If gpt_scoring_model is set, it is how this client\'s own GPT scores: use its factors for fit_score and its thresholds for the verdict. A job whose description is empty cannot be approved.', jobs };
      }
      case 'update_profile':
        if (!a.profile || typeof a.profile !== 'object' || !(a.profile.titles || a.profile.locations)) throw new Error('profile must be the full profile object including titles and locations');
        return this.queue(c, 'profile', a.profile);
      case 'add_searches':
        if (!Array.isArray(a.searches) || !a.searches.length) throw new Error('searches must be a non-empty array');
        return this.queue(c, 'searches', a.searches.slice(0, 20));
      case 'add_jobs':
        if (!Array.isArray(a.jobs) || !a.jobs.length) throw new Error('jobs must be a non-empty array');
        {
          const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null && String(o[k]).trim()) return String(o[k]).trim(); return ''; };
          const jobs = a.jobs.slice(0, 25).map((j) => ({
            url: pick(j, ['url', 'apply_url', 'applyUrl', 'job_url', 'direct_url', 'link', 'href']),
            title: pick(j, ['title', 'job_title', 'role', 'position']),
            company: pick(j, ['company', 'employer', 'company_name', 'organization']),
            location: pick(j, ['location', 'job_location', 'city']),
            posted: pick(j, ['posted', 'posted_at', 'postedAt', 'date_posted', 'posted_date', 'posting_age', 'published']),
            description: pick(j, ['description', 'job_description', 'text', 'summary']),
          }));
          const bad = jobs.map((j, i) => (!j.title ? `job ${i + 1} has no title` : !/^https?:\/\//i.test(j.url) ? `job ${i + 1} ("${j.title}") has no http(s) url` : '')).filter(Boolean);
          if (bad.length) throw new Error('Nothing was queued. Each job needs "url" (a full https link) and "title". Problems: ' + bad.join('; '));
          return this.queue(c, 'jobs', jobs);
        }
      case 'run_sweep':
        return this.queue(c, 'sweep', {});
      case 'set_job_verdicts':
        if (!Array.isArray(a.results) || !a.results.length) throw new Error('results must be a non-empty array');
        return this.queue(c, 'verdicts', a.results.slice(0, 50));
      case 'set_directive':
        if (!String(a.text || '').trim()) throw new Error('text is required');
        return this.queue(c, 'directive', String(a.text).slice(0, 1500));
      default:
        throw new Error('Unknown tool: ' + name);
    }
  }
}
