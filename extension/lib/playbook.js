// Turns a client profile into a concrete, ordered list of searches to run today.
// Every search has a stable id so runs, captures and approvals can be attributed to it.

export const GROUPS = [
  { key: 'li', title: 'LinkedIn, last 24 hours', hint: 'Sorted newest first. No experience-level filter on purpose: LinkedIn leaves many roles untagged and that filter hides them.' },
  { key: 'ai', title: 'LinkedIn AI job search', hint: 'Copies the prompt and opens LinkedIn Jobs. Paste it into the AI search bar.' },
  { key: 'ats', title: 'Straight from company ATS (Google X-ray)', hint: 'Roles on Greenhouse, Lever, Ashby, Workday and others, indexed in the last 24 hours. Fewer applicants than LinkedIn.' },
  { key: 'boards', title: 'Other boards', hint: 'Same titles on other sources, filtered to the last day where the site allows it.' },
  { key: 'co', title: 'Target companies', hint: 'Daily check of the named employers for this client.' },
  { key: 'custom', title: 'From the brain', hint: 'Extra searches your GPT or Muse told the extension to add.' },
];

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

const quoteOr = (arr) => arr.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
const WT = { onsite: '1', remote: '2', hybrid: '3' };

function liUrl({ keywords, location, mode, seconds = 86400 }) {
  // LinkedIn's newer search ignores the location parameter and uses the account's default
  // country, so the place is also written into the search text, which it does honour.
  const p = new URLSearchParams({ keywords: location ? `${keywords} in ${location}` : keywords, f_TPR: 'r' + seconds, sortBy: 'DD' });
  if (location) p.set('location', location);
  if (WT[mode]) p.set('f_WT', WT[mode]);
  return 'https://www.linkedin.com/jobs/search/?' + p.toString();
}

const google = (q, lastDay) => 'https://www.google.com/search?' + new URLSearchParams(lastDay ? { q, tbs: 'qdr:d' } : { q }).toString();

export function buildPlaybook(client) {
  const p = client.profile;
  const out = [];
  const push = (group, label, kind, body, why = '') => {
    const payload = kind === 'link' ? body.url : body.text;
    out.push({ id: hash(group + '|' + label + '|' + payload), group, label, kind, why, ...body });
  };

  if (p) {
    const core = p.titles.core.slice(0, 5);
    const adjacent = p.titles.adjacent.slice(0, 5);
    const stretch = p.titles.stretch.slice(0, 3);
    const locs = p.locations.filter((l) => l.mode !== 'remote' && !/^remote$/i.test(l.name)).slice(0, 4);
    const wantsRemote = p.remote_ok || p.locations.some((l) => l.mode === 'remote' || /^remote$/i.test(l.name));
    const not = p.title_exclude.length ? ` NOT (${quoteOr(p.title_exclude.slice(0, 6))})` : '';
    const kw = (titles) => `(${quoteOr(titles)})${not}`;

    // --- LinkedIn classic, 24h ---
    if (core.length) {
      for (const l of locs) {
        push('li', `Core titles in ${l.name}`, 'link', { url: liUrl({ keywords: kw(core), location: l.name, mode: l.mode }) }, l.mode !== 'any' ? l.mode : '');
      }
      if (wantsRemote) push('li', `Core titles, remote (${p.country})`, 'link', { url: liUrl({ keywords: kw(core), location: p.country, mode: 'remote' }) });
      if (!locs.length && !wantsRemote) push('li', `Core titles (${p.country})`, 'link', { url: liUrl({ keywords: kw(core), location: p.country }) });
    }
    if (adjacent.length) {
      for (const l of locs.slice(0, 2)) push('li', `Adjacent titles in ${l.name}`, 'link', { url: liUrl({ keywords: kw(adjacent), location: l.name, mode: l.mode }) });
      if (wantsRemote) push('li', 'Adjacent titles, remote', 'link', { url: liUrl({ keywords: kw(adjacent), location: p.country, mode: 'remote' }) });
    }
    if (stretch.length) {
      const l = locs[0];
      push('li', `Stretch titles${l ? ' in ' + l.name : ''}`, 'link', { url: liUrl({ keywords: kw(stretch), location: l ? l.name : p.country, mode: l ? l.mode : wantsRemote ? 'remote' : '' }) });
    }
    if (core.length) {
      const l = locs[0];
      push('li', `Re-sweep: core titles, last 4 hours${l ? ' in ' + l.name : ''}`, 'link',
        { url: liUrl({ keywords: kw(core), location: l ? l.name : p.country, mode: l ? l.mode : wantsRemote ? 'remote' : '', seconds: 14400 }) },
        'Run again later in the day to catch new posts first');
    }

    // --- LinkedIn AI prompts ---
    const li = 'https://www.linkedin.com/jobs/';
    p.linkedin_ai_prompts.slice(0, 8).forEach((text, i) => push('ai', `GPT prompt ${i + 1}`, 'copy', { text, url: li }, text));
    // Skip the level prefix when the titles already carry it ("Senior Product Manager").
    const sen = p.seniority && !core.slice(0, 3).some((t) => t.toLowerCase().includes(p.seniority.toLowerCase())) ? p.seniority + '-level ' : '';
    const ind = p.industries.target.length ? ` at ${p.industries.target.slice(0, 3).join(', ')} companies` : '';
    const exc = [...p.title_exclude.slice(0, 4), ...p.industries.avoid.slice(0, 2)];
    const tail = `${p.years_experience ? ` Around ${p.years_experience} years of experience.` : ''}${exc.length ? ` Exclude ${exc.join(', ')}.` : ''} Posted in the past 24 hours.`;
    if (core.length) {
      for (const l of locs.slice(0, 2)) {
        const text = `${sen}${core.slice(0, 3).join(' or ')} roles in ${l.name}${l.mode !== 'any' ? ` (${l.mode})` : ''}${ind}.${tail}`;
        push('ai', `Core titles in ${l.name}`, 'copy', { text, url: li }, text);
      }
      if (wantsRemote) {
        const text = `Fully remote ${sen}${core.slice(0, 3).join(' or ')} roles in ${p.country}${ind}.${tail}`;
        push('ai', 'Core titles, remote', 'copy', { text, url: li }, text);
      }
    }
    if (p.skills.must.length && (core.length || adjacent.length)) {
      const where = locs[0] ? ` in ${locs[0].name}` : wantsRemote ? ' that are remote' : '';
      const text = `Jobs${where} that need ${p.skills.must.slice(0, 4).join(', ')}, similar to ${(adjacent.length ? adjacent : core).slice(0, 2).join(' or ')}.${tail}`;
      push('ai', 'Skills-led (finds odd titles)', 'copy', { text, url: li }, text);
    }

    // --- ATS X-ray ---
    const xt = core.slice(0, 3);
    if (xt.length) {
      const place = locs[0] ? ` "${locs[0].name.split(',')[0]}"` : wantsRemote ? ' "remote"' : '';
      const sets = [
        ['Greenhouse, Lever, Ashby', 'site:boards.greenhouse.io OR site:job-boards.greenhouse.io OR site:jobs.lever.co OR site:jobs.ashbyhq.com'],
        ['Workday, SmartRecruiters, Workable', 'site:myworkdayjobs.com OR site:jobs.smartrecruiters.com OR site:apply.workable.com'],
        ['iCIMS, Jobvite, BambooHR, Rippling', 'site:icims.com OR site:jobs.jobvite.com OR site:bamboohr.com OR site:ats.rippling.com'],
      ];
      for (const [label, sites] of sets) push('ats', label, 'link', { url: google(`(${sites}) (${quoteOr(xt)})${place}`, true) });
      if (locs[0] && wantsRemote) push('ats', 'Greenhouse, Lever, Ashby (remote)', 'link', { url: google(`(${sets[0][1]}) (${quoteOr(xt)}) "remote"`, true) });
    }

    // --- Other boards ---
    if (core.length) {
      const where = locs[0] ? locs[0].name : wantsRemote ? 'Remote' : '';
      const q = quoteOr(core.slice(0, 3));
      push('boards', `Indeed, last 24h${where ? ' (' + where + ')' : ''}`, 'link', { url: 'https://www.indeed.com/jobs?' + new URLSearchParams({ q: `(${q})`, l: where, fromage: '1', sort: 'date' }) });
      push('boards', `Google Jobs${where ? ' (' + where + ')' : ''}`, 'link', { url: 'https://www.google.com/search?' + new URLSearchParams({ q: `${core[0]} jobs ${where} posted in the last day`, udm: '8' }) });
      push('boards', `ZipRecruiter, last day${where ? ' (' + where + ')' : ''}`, 'link', { url: 'https://www.ziprecruiter.com/jobs-search?' + new URLSearchParams({ search: core[0], location: where, days: '1' }) });
      push('boards', 'HiringCafe (ATS-direct postings)', 'copy', { text: core.slice(0, 3).join(', '), url: 'https://hiring.cafe/' }, 'Copies the titles and opens HiringCafe. Set Date Posted to 24 hours.');
    }
    for (const b of p.market_intel.niche_boards.slice(0, 6)) {
      if (b.url) push('boards', b.name, 'link', { url: b.url }, b.why);
    }
    p.boolean_strings.slice(0, 5).forEach((text, i) => push('boards', `Boolean string ${i + 1}`, 'copy', { text }, text));

    // --- Target companies ---
    const ct = [...core.slice(0, 2), ...adjacent.slice(0, 1)];
    for (const c of p.companies.target.slice(0, 12)) {
      if (!ct.length) break;
      push('co', c, 'link', { url: liUrl({ keywords: `"${c.replace(/"/g, '')}" (${quoteOr(ct)})`, location: p.country }) }, 'LinkedIn, last 24 hours');
    }
  }

  // --- Searches added by the brain ---
  for (const s of client.customSearches || []) {
    if (s.kind === 'url') push('custom', s.label, 'link', { url: s.text }, s.why || '');
    else push('custom', s.label, 'copy', { text: s.text, url: s.kind === 'linkedin_ai' ? 'https://www.linkedin.com/jobs/' : undefined }, s.why || s.text);
  }
  return out;
}

// Per-search counts: runs today, plus captures and approvals attributed to the search.
export function searchStats(client, day) {
  const stats = {};
  const get = (id) => (stats[id] ||= { runsToday: 0, captured: 0, approved: 0 });
  for (const [id, n] of Object.entries(client.runs?.[day] || {})) get(id).runsToday = n;
  for (const j of client.jobs) {
    if (!j.searchId) continue;
    const s = get(j.searchId);
    s.captured++;
    if (j.status === 'approved' || j.status === 'applied') s.approved++;
  }
  return stats;
}
