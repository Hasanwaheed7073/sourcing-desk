// Local pre-screen: a fast, explainable filter that decides whether a captured job
// is worth spending a GPT vetting slot on. It never replaces the GPT verdict.

const ABBR = { sr: 'senior', jr: 'junior', mgr: 'manager', vp: 'vice president', svp: 'senior vice president', dir: 'director', engr: 'engineer' };

export const norm = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ')
  .replace(/[^a-z0-9+#]+/g, ' ').split(' ').filter(Boolean).map((w) => ABBR[w] || w).join(' ');

export const has = (hay, needle) => needle && (' ' + hay + ' ').includes(' ' + needle + ' ');

export function titleHit(jobTitle, list) {
  const jt = norm(jobTitle);
  const set = new Set(jt.split(' '));
  return (list || []).find((t) => {
    const n = norm(t);
    return n && (has(jt, n) || n.split(' ').every((w) => set.has(w)));
  });
}

function level(text) {
  const t = ' ' + norm(text) + ' ';
  if (/ (chief|vice president|cto|ceo|cfo|coo|cmo) /.test(t)) return 5;
  if (/ (director|head) /.test(t)) return 4;
  if (/ (senior|lead|staff|principal) /.test(t)) return 3;
  if (/ (intern|internship|graduate|entry|junior|apprentice|trainee) /.test(t)) return 1;
  return 2;
}

// What a posting says about visa sponsorship. "No" is tested first: "unable to sponsor" contains "able to sponsor".
const NEG = "(?:unable|not able|cannot|can not|can't|will not|won't|does not|doesn't|do not|don't|are not|aren't|not in a position)";
export const SPONSOR_NO = new RegExp([
  NEG + '\\s+(?:be\\s+)?(?:able\\s+)?(?:to\\s+)?(?:currently\\s+)?sponsor',
  NEG + '\\s+(?:be\\s+)?(?:able\\s+)?(?:to\\s+)?(?:currently\\s+)?(?:provide|offer|support|consider|assist)[^.\\n]{0,60}?(?:sponsorship|visa)',
  '\\bno\\s+(?:visa\\s+|work\\s+)?sponsorship',
  'without\\s+(?:the\\s+need\\s+for\\s+|requiring\\s+|needing\\s+)?(?:visa\\s+|employer\\s+|company\\s+)?sponsorship',
  "sponsorship\\s+(?:is\\s+|will\\s+)?(?:not|unavailable|isn't|won't)",
  'not\\s+eligible\\s+for\\s+(?:visa\\s+)?sponsorship',
].join('|'), 'i');
export const SPONSOR_YES = new RegExp([
  '(?:visa\\s+)?sponsorship\\s+(?:is\\s+|may\\s+be\\s+|can\\s+be\\s+|will\\s+be\\s+)?(?:available|offered|provided|considered|possible)',
  '(?:will|can|able\\s+to|happy\\s+to|do)\\s+(?:offer\\s+|provide\\s+)?(?:visa\\s+)?sponsor',
  'skilled\\s+worker\\s+(?:visa\\s+)?(?:sponsorship|route|licen[cs]e)',
  'certificate\\s+of\\s+sponsorship', 'licen[cs]ed\\s+sponsor', 'h-?1b\\s+(?:sponsorship|transfer)',
].join('|'), 'i');

// Highest number of years of experience the posting asks for, or null when it names none.
export function yearsRequired(raw) {
  const text = String(raw || '');
  let need = null;
  for (const m of text.matchAll(/\b(\d{1,2})\s*\+?\s*(?:(?:-|–|to)\s*\d{1,2}\s*\+?\s*)?(?:years?|yrs?)\b/gi)) {
    const n = Number(m[1]);
    if (!n || n > 25) continue;
    // "5 years" only counts next to experience wording, so "18 years of age" or "a 2 year contract" do not.
    const around = text.slice(Math.max(0, m.index - 50), m.index + m[0].length + 70).toLowerCase();
    if (!/experience|\bexp\b|pqe|post[- ]qualif|similar (role|position)|track record|background|working (in|as|with|on)|hands[- ]on/.test(around)) continue;
    need = Math.max(need ?? 0, n);
  }
  return need;
}

// "3 hours ago", "Reposted 2 days ago", "Just posted", "2026-11-26" -> age in hours (null if unknown)
export function parsePosted(text, now = Date.now()) {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return null;
  const iso = t.match(/\d{4}-\d{2}-\d{2}(t[\d:.]+(z|[+-]\d{2}:?\d{2})?)?/);
  if (iso) {
    const ms = Date.parse(iso[0].toUpperCase());
    if (!isNaN(ms)) return Math.max(1, Math.round((now - ms) / 36e5));
  }
  if (/just (now|posted)|moments? ago|few seconds/.test(t)) return 1;
  const m = t.match(/(\d+)\+?\s*(minute|min|hour|hr|day|week|month|mo)s?\b/) || t.match(/\b(\d+)\s*([hdwm])\b/);
  if (m) {
    const n = Number(m[1]);
    const u = m[2];
    if (u.startsWith('mi')) return 1;
    if (u.startsWith('h')) return n;
    if (u.startsWith('d')) return n * 24;
    if (u.startsWith('w')) return n * 168;
    return n * 720;
  }
  if (/yesterday/.test(t)) return 24;
  if (/today/.test(t)) return 12;
  return null;
}

export function canonicalUrl(url) {
  try {
    const u = new URL(url);
    if (/linkedin\.com$/.test(u.hostname)) {
      const id = (u.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d+)/) || [])[1] || u.searchParams.get('currentJobId');
      if (id) return `https://www.linkedin.com/jobs/view/${id}/`;
    }
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|gh_src|source|src|ref|refId|trk|trackingId|lever-source|fbclid|gclid)/i.test(k)) u.searchParams.delete(k);
    }
    return u.toString();
  } catch { return String(url || ''); }
}

export function findDuplicate(job, jobs) {
  const url = canonicalUrl(job.url);
  const ct = norm(job.company) + '|' + norm(job.title);
  return jobs.find((j) => j.id !== job.id && (
    (url && canonicalUrl(j.url) === url) ||
    // Same employer and title in a different place is a different vacancy, so location must agree too.
    (norm(job.company) && norm(job.title) && norm(j.company) + '|' + norm(j.title) === ct &&
      (!norm(job.location) || !norm(j.location) || norm(job.location) === norm(j.location)))
  ));
}

export function prescreen(job, profile) {
  const reasons = [];
  const add = (delta, text) => { score += delta; reasons.push({ sign: delta > 0 ? '+' : delta < 0 ? '-' : '!', text }); };
  let score = 30;
  if (!profile) return { score: 50, verdict: 'unknown', reasons: [{ sign: '!', text: 'No client profile yet, so nothing to screen against' }] };

  const title = job.title || '';
  const desc = norm(job.description);
  const company = norm(job.company);

  // Company lists
  if (company && profile.companies.avoid.some((c) => norm(c) === company || has(company, norm(c)))) {
    return { score: 0, verdict: 'skip', reasons: [{ sign: '-', text: 'Company is on the avoid list' }] };
  }
  if (company && profile.companies.target.some((c) => has(company, norm(c)))) add(10, 'Target company');

  // Title
  const core = titleHit(title, profile.titles.core);
  const adj = !core && titleHit(title, profile.titles.adjacent);
  const stretch = !core && !adj && titleHit(title, profile.titles.stretch);
  if (core) add(35, `Core title match (${core})`);
  else if (adj) add(25, `Adjacent title (${adj})`);
  else if (stretch) add(15, `Stretch title (${stretch})`);
  else add(-10, 'Title is not on the target list');

  const bad = profile.title_exclude.find((w) => has(norm(title), norm(w)));
  if (bad) add(-40, `Title contains excluded word "${bad}"`);

  if (!core && profile.seniority) {
    const gap = level(title) - level(profile.seniority);
    if (gap <= -2) add(-25, 'Title looks too junior for this client');
    else if (gap >= 2) add(-25, 'Title looks too senior for this client');
  }

  // Location
  const loc = norm(job.location);
  const remote = job.remote || /\bremote\b/i.test(job.location || '') || /\bremote\b/i.test(title);
  if (remote && profile.remote_ok) add(20, 'Remote, and client accepts remote');
  else if (loc) {
    const hit = profile.locations.find((l) => {
      const city = norm(l.name.split(',')[0]);
      return city && city !== 'remote' && has(loc, city);
    });
    if (hit) add(20, `In target location (${hit.name})`);
    else if (profile.locations.length) add(-20, `Location "${job.location}" is outside the target areas`);
  } else reasons.push({ sign: '!', text: 'Location not detected, check it' });

  // Freshness and competition
  const hrs = job.postedHours;
  if (hrs == null) reasons.push({ sign: '!', text: 'Posting age unknown' });
  else if (hrs <= 24) add(10, `Fresh: posted ${hrs <= 1 ? 'within the hour' : hrs + 'h ago'}`);
  else if (hrs <= 72) add(-5, `Posted ${Math.round(hrs / 24)}d ago, outside the 24h window`);
  else add(-15, `Stale: posted ${Math.round(hrs / 24)}d ago`);
  if (/repost/i.test(job.postedText || '')) add(-8, 'Reposted listing, older than it looks');
  if (/over\s+\d{3,}|\b[2-9]\d{2,}\+?\s+applicants/i.test(job.applicants || '')) add(-5, `Crowded (${job.applicants})`);

  // Skills
  if (desc && profile.skills.must.length) {
    const hits = profile.skills.must.filter((s) => has(desc, norm(s)));
    const ratio = hits.length / profile.skills.must.length;
    if (ratio >= 0.5) add(15, `JD names ${hits.length}/${profile.skills.must.length} must-have skills`);
    else if (ratio >= 0.25) add(7, `JD names ${hits.length}/${profile.skills.must.length} must-have skills`);
    else add(-10, `JD names only ${hits.length}/${profile.skills.must.length} must-have skills`);
  } else if (!desc) reasons.push({ sign: '!', text: 'No description captured, skills not checked' });

  // Hard blockers in the JD text
  const raw = job.description || '';
  const flag = profile.red_flag_phrases.find((p) => has(desc, norm(p)));
  if (flag) add(-35, `Red-flag phrase in JD: "${flag}"`);
  if (profile.needs_sponsorship && SPONSOR_NO.test(raw)) add(-40, 'JD says no visa sponsorship');
  if (profile.years_experience) {
    const need = yearsRequired(raw) || 0;
    if (need > profile.years_experience + 2) add(-15, `Asks for ${need}+ years (client has ${profile.years_experience})`);
  }

  score = Math.max(0, Math.min(100, score));
  const verdict = score >= 60 ? 'vet' : score >= 40 ? 'borderline' : 'skip';
  return { score, verdict, reasons };
}
