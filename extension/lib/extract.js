// Runs inside the job page via chrome.scripting.executeScript, so it must stay
// fully self-contained (no imports, no outer variables).
export function extractJob() {
  const clean = (s) => String(s || '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const txt = (e) => (e ? clean(e.innerText || e.textContent) : '');
  const q = (...sels) => {
    for (const s of sels) {
      try { const e = document.querySelector(s); if (e && txt(e)) return e; } catch { /* bad selector */ }
    }
    return null;
  };
  const meta = (n) => document.querySelector(`meta[property="${n}"],meta[name="${n}"]`)?.content || '';
  const htmlToText = (html) => {
    const withBreaks = String(html || '').replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, '$&\n');
    return clean(new DOMParser().parseFromString(withBreaks, 'text/html').body.textContent);
  };
  const AGE = /(reposted\s+)?(just (now|posted)|\d+\+?\s*(minute|min|hour|hr|day|week|month)s?\s+ago|yesterday|posted today)/i;

  const out = { url: location.href, host: location.hostname, title: '', company: '', location: '', postedText: '', applicants: '', description: '', remote: false };

  // 1. Structured data (Greenhouse, Lever, Ashby, Workday, Indeed and most ATS pages ship it)
  const nodes = [];
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const walk = (v) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') { nodes.push(v); if (v['@graph']) walk(v['@graph']); }
      };
      walk(JSON.parse(s.textContent));
    } catch { /* ignore broken JSON-LD */ }
  }
  const jp = nodes.find((n) => [].concat(n['@type'] || []).includes('JobPosting'));
  if (jp) {
    out.title = clean(jp.title);
    out.company = clean(jp.hiringOrganization?.name || (typeof jp.hiringOrganization === 'string' ? jp.hiringOrganization : ''));
    const locs = [].concat(jp.jobLocation || []).map((l) => {
      const a = l?.address;
      if (typeof a === 'string') return a;
      return [a?.addressLocality, a?.addressRegion, a?.addressCountry?.name || (typeof a?.addressCountry === 'string' ? a.addressCountry : '')].filter(Boolean).join(', ');
    }).filter(Boolean);
    out.location = clean(locs.slice(0, 3).join(' / '));
    out.remote = /TELECOMMUTE/i.test(String(jp.jobLocationType || ''));
    if (out.remote && !out.location) out.location = 'Remote';
    out.postedText = clean(jp.datePosted);
    out.description = htmlToText(jp.description);
  }

  // 2. LinkedIn (signed-in job view, search split view, and public job pages)
  if (/linkedin\.com$/.test(location.hostname)) {
    const id = (location.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d+)/) || [])[1] || new URLSearchParams(location.search).get('currentJobId');
    if (id) out.url = `https://www.linkedin.com/jobs/view/${id}/`;
    const t = q('.job-details-jobs-unified-top-card__job-title', '.jobs-unified-top-card__job-title', '.top-card-layout__title', '.jobs-details h1', 'main h1', 'h1');
    const c = q('.job-details-jobs-unified-top-card__company-name', '.jobs-unified-top-card__company-name', '.topcard__org-name-link', '.top-card-layout__card a[href*="/company/"]', '.jobs-details a[href*="/company/"]');
    const line = q('.job-details-jobs-unified-top-card__primary-description-container', '.job-details-jobs-unified-top-card__tertiary-description-container', '.jobs-unified-top-card__primary-description', '.topcard__flavor-row');
    const d = q('#job-details', '.jobs-description__content', '.jobs-description-content__text', '.jobs-box__html-content', '.show-more-less-html__markup', '.description__text');
    if (t) out.title = txt(t);
    if (c) out.company = txt(c);
    if (line) {
      const parts = txt(line).split(/\s*[·•]\s*|\n+/).map(clean).filter(Boolean);
      out.location = parts.find((p) => !AGE.test(p) && !/applicant|clicked apply|promoted|actively|responses/i.test(p)) || out.location;
      out.postedText = parts.find((p) => AGE.test(p)) || out.postedText;
      out.applicants = parts.find((p) => /applicant|clicked apply/i.test(p)) || '';
    }
    const pub = q('.posted-time-ago__text');
    if (pub) out.postedText = txt(pub);
    const pubLoc = q('.topcard__flavor--bullet');
    if (pubLoc && !line) out.location = txt(pubLoc);
    if (d) out.description = txt(d);
    // LinkedIn's newer job pages have no stable class names: read the "About the job" block,
    // the "Title | Company | LinkedIn" tab title, and the "Location · age · applicants" line.
    const about = q('[componentkey^="JobDetails_AboutTheJob"]');
    if (about) {
      if (!d) out.description = txt(about).replace(/^About the job\s*/i, '').replace(/\s*…\s*more\s*$/i, '');
      const [pageTitle, pageCompany] = document.title.split(' | ').map(clean);
      if (!t && pageTitle && !/^linkedin$/i.test(pageTitle)) out.title = pageTitle.replace(/^\(\d+\)\s*/, '');
      if (!c && pageCompany && !/^linkedin$/i.test(pageCompany)) out.company = pageCompany;
      if (!line) {
        const head = (document.querySelector('main') || document.body).innerText.split(/about the job/i)[0].split('\n').map(clean);
        const info = head.find((s) => /\s·\s/.test(s) && (AGE.test(s) || /applicant|clicked apply/i.test(s)));
        if (info) {
          const parts = info.split(/\s*·\s*/).map(clean).filter(Boolean);
          out.location = parts.find((p) => !AGE.test(p) && !/applicant|clicked apply|promoted|actively|responses/i.test(p)) || out.location;
          out.postedText = parts.find((p) => AGE.test(p)) || out.postedText;
          out.applicants = parts.find((p) => /applicant|clicked apply/i.test(p)) || '';
        }
      }
    }
  }

  // 3. Generic fallbacks for anything still missing
  if (!out.title) out.title = txt(q('h1', '[class*="job-title" i]', '[class*="jobTitle" i]', '[data-testid*="title" i]')) || clean(meta('og:title') || document.title);
  if (!out.company) out.company = txt(q('[class*="company-name" i]', '[class*="companyName" i]', '[data-testid*="company" i]')) || clean(meta('og:site_name'));
  if (!out.location) out.location = txt(q('[class*="job-location" i]', '[class*="jobLocation" i]', '[data-testid*="location" i]', '.location', '[class*="location" i]')).split('\n')[0].slice(0, 120);
  if (!out.description && !/linkedin.com$/.test(location.hostname)) {
    const d = q('[class*="job-description" i]', '[class*="jobDescription" i]', '[id*="job-description" i]', '[id*="jobDescription" i]', '[data-testid*="description" i]', '.posting-page', '.job__description', 'article', 'main', '#content');
    out.description = txt(d || document.body);
  }
  if (!out.postedText) {
    const m = (document.querySelector('main') || document.body).innerText.slice(0, 20000).match(AGE);
    if (m) out.postedText = clean(m[0]);
  }

  // A deliberate text selection always wins as the description.
  const sel = clean(String(window.getSelection?.() || ''));
  if (sel.length > 200) out.description = sel;

  if (/\bremote\b/i.test(out.location)) out.remote = true;
  out.title = out.title.split('\n')[0].slice(0, 200);
  out.company = out.company.split('\n')[0].slice(0, 120);
  out.description = out.description.slice(0, 9000);
  return out;
}
