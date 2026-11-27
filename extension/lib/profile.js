// The "search profile" is the contract between the client's GPT (or any brain LLM)
// and this extension. The GPT fills it in; the extension turns it into searches.

export const PROFILE_SHAPE = `{
  "client_name": "",
  "headline": "one line: who this person is as a candidate",
  "seniority": "e.g. Senior, Lead, Director",
  "years_experience": 0,
  "country": "country the search runs in, e.g. United States",
  "titles": {
    "core": ["3-6 exact job titles the client is a strong match for"],
    "adjacent": ["3-6 titles that hire the same skill set under a different name"],
    "stretch": ["0-3 one-level-up or pivot titles worth a look"]
  },
  "locations": [
    { "name": "City, ST", "mode": "onsite | hybrid | remote | any", "priority": 1 }
  ],
  "remote_ok": true,
  "work_authorization": "",
  "needs_sponsorship": false,
  "salary_floor": "",
  "industries": { "target": [], "avoid": [] },
  "skills": { "must": ["5-10 skills a matching JD will name"], "nice": [] },
  "title_exclude": ["words in a job TITLE that mean wrong role, e.g. Intern, Sales"],
  "red_flag_phrases": ["exact phrases in a JD that disqualify, e.g. 'active TS/SCI'"],
  "companies": {
    "target": ["named employers worth checking daily"],
    "avoid": ["employers to never capture (current/past employer, blacklisted)"],
    "archetypes": ["kinds of employers that hire this profile"]
  },
  "deal_breakers": ["plain-language deal breakers"],
  "market_intel": {
    "hubs": [{ "location": "", "why": "why roles for this client concentrate here" }],
    "employer_types": ["who is hiring this profile right now in these areas"],
    "niche_boards": [{ "name": "", "url": "https://...", "why": "" }],
    "notes": "anything about how these roles are posted, titled or hidden"
  },
  "linkedin_ai_prompts": ["4-6 natural-language prompts for LinkedIn's AI job search"],
  "boolean_strings": ["3-5 boolean strings for classic job search boxes"],
  "vetting_rubric": ["5-8 checks that decide if a role is apply-ready and likely to interview"]
}`;

const str = (v) => (v == null ? '' : String(v).trim());

function list(v) {
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x.trim() : x)).filter(Boolean);
  if (typeof v === 'string' && v.trim()) return v.split(/\s*[;\n]\s*|\s*,\s*(?![A-Z]{2}\b)/).map((s) => s.trim()).filter(Boolean);
  return [];
}
const strings = (v) => list(v).map((x) => (typeof x === 'string' ? x : str(x.name || x.title || x.text || ''))).filter(Boolean);
const httpUrl = (u) => (/^https?:\/\//i.test(str(u)) ? str(u) : '');

export function normalizeProfile(p) {
  p = p || {};
  const t = p.titles || {};
  const titles = Array.isArray(t)
    ? { core: strings(t), adjacent: [], stretch: [] }
    : { core: strings(t.core), adjacent: strings(t.adjacent), stretch: strings(t.stretch) };
  const mi = p.market_intel || {};
  const co = p.companies || {};
  const ind = p.industries || {};
  const sk = p.skills || {};
  return {
    client_name: str(p.client_name),
    headline: str(p.headline),
    seniority: str(p.seniority),
    years_experience: Number(p.years_experience) || 0,
    country: str(p.country) || 'United States',
    titles,
    locations: list(p.locations).map((l, i) => (typeof l === 'string'
      ? { name: l, mode: 'any', priority: i + 1 }
      : { name: str(l.name || l.location), mode: (str(l.mode) || 'any').toLowerCase(), priority: Number(l.priority) || i + 1 }
    )).filter((l) => l.name).sort((a, b) => a.priority - b.priority),
    remote_ok: p.remote_ok !== false && p.remote_ok !== 'false',
    work_authorization: str(p.work_authorization),
    needs_sponsorship: p.needs_sponsorship === true || p.needs_sponsorship === 'true',
    salary_floor: str(p.salary_floor),
    industries: { target: strings(Array.isArray(ind) ? ind : ind.target), avoid: strings(ind.avoid) },
    skills: { must: strings(Array.isArray(sk) ? sk : sk.must), nice: strings(sk.nice) },
    title_exclude: strings(p.title_exclude || p.keywords_exclude),
    red_flag_phrases: strings(p.red_flag_phrases),
    companies: { target: strings(co.target), avoid: strings(co.avoid), archetypes: strings(co.archetypes) },
    deal_breakers: strings(p.deal_breakers),
    market_intel: {
      hubs: list(mi.hubs).map((h) => (typeof h === 'string' ? { location: h, why: '' } : { location: str(h.location || h.name), why: str(h.why) })).filter((h) => h.location),
      employer_types: strings(mi.employer_types),
      niche_boards: list(mi.niche_boards).map((b) => (typeof b === 'string' ? { name: b, url: '', why: '' } : { name: str(b.name), url: httpUrl(b.url), why: str(b.why) })).filter((b) => b.name),
      notes: str(mi.notes),
    },
    linkedin_ai_prompts: strings(p.linkedin_ai_prompts),
    boolean_strings: strings(p.boolean_strings),
    vetting_rubric: strings(p.vetting_rubric),
  };
}

// Pull the first JSON value out of a chat reply (code fences, prose around it, smart quotes).
export function extractJson(text) {
  const src = String(text || '');
  const candidates = [];
  for (const m of src.matchAll(/```(?:json|JSON)?\s*([\s\S]*?)```/g)) candidates.push(m[1]);
  candidates.push(src);
  for (const c of candidates) {
    for (const variant of [c, c.replace(/[“”]/g, '"').replace(/[‘’]/g, "'")]) {
      const found = scan(variant);
      if (found !== undefined) return found;
    }
  }
  throw new Error('No JSON found in that text. Copy the whole GPT reply, including the code block.');
}

function scan(s) {
  for (let i = 0; i < s.length; i++) {
    const open = s[i];
    if (open !== '{' && open !== '[') continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) {
          try {
            const v = JSON.parse(s.slice(i, j + 1).replace(/,\s*([}\]])/g, '$1'));
            if (v && typeof v === 'object' && (Array.isArray(v) ? v.length : Object.keys(v).length)) return v;
          } catch { /* keep scanning */ }
          break;
        }
      }
    }
  }
  return undefined;
}

// A pasted reply can carry a profile, a scoring model, vetting verdicts, extra searches, or a mix.
export function classify(data) {
  const out = { profile: null, vet: null, searches: null, model: null };
  const isVetRow = (r) => r && typeof r === 'object' && r.id != null && r.verdict != null;
  if (Array.isArray(data)) {
    if (data.some(isVetRow)) out.vet = data.filter(isVetRow);
    return out;
  }
  for (const k of ['results', 'vetting', 'verdicts', 'jobs']) {
    if (Array.isArray(data[k]) && data[k].some(isVetRow)) out.vet = data[k].filter(isVetRow);
  }
  if (Array.isArray(data.add_searches)) out.searches = data.add_searches;
  // The scoring model: wrapped as the prompt asks, or sent bare with its factors at the top level.
  const model = data.scoring_model || data.scoringModel || (data.factors && typeof data.factors === 'object' ? data : null);
  if (model && typeof model === 'object' && model.factors) out.model = model;
  const prof = data.profile && typeof data.profile === 'object' ? data.profile : data;
  if (prof.titles || prof.locations || prof.skills) out.profile = prof;
  return out;
}
