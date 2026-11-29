// Applying changes to client data. Shared by the side panel (pasted replies, live sync)
// and the background worker (sync while the panel is closed).
import { normalizeProfile } from './profile.js';
import { parsePosted, canonicalUrl, findDuplicate } from './score.js';
import { syncOnce } from './sync.js';
import { startSweep, sweepRunning, badDescription } from './sweep.js';
import { normalizeModel, screenJob, learn, rescore } from './gptmodel.js';
import { ageJob, noteVerdictDates } from './vacancy.js';

const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');

// { "Industry": 12, "Level": "8 of 10" } -> { Industry: 12, Level: 8 }
function factorPoints(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    const n = typeof x === 'number' ? x : Number((String(x).match(/-?\d+(?:\.\d+)?/) || [])[0]);
    if (Number.isFinite(n)) out[String(k).slice(0, 60)] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

// Applies a profile, a scoring model, vetting verdicts and/or new searches to a client. Shared by
// pasted replies and brain commands. `by` says who gave the verdicts: 'gpt' (a pasted reply from
// the client's GPT) or 'brain'. Only the GPT's own scores are used to tune the predictions.
export function applyParts(c, parts, by = 'gpt') {
  const done = [];
  const now = Date.now();
  let changed = false, newRules = false, scored = 0;
  if (parts.profile) {
    c.profile = normalizeProfile(parts.profile);
    c.profileUpdatedAt = now;
    if (c.profile.client_name && /^new client$/i.test(c.name)) c.name = c.profile.client_name;
    changed = true;
    done.push('search profile updated');
  }
  // Verdicts are recorded before any new scoring rules in the same reply are taken in, so
  // "predicted" stays what the tool really expected before it saw the answer.
  if (parts.vet) {
    let n = 0;
    for (const r of parts.vet) {
      const j = c.jobs.find((x) => x.jid.toLowerCase() === String(r.id).trim().toLowerCase());
      if (!j) continue;
      const v = String(r.verdict).toLowerCase();
      j.status = /apply|approve|yes/.test(v) ? 'approved' : /maybe|borderline/.test(v) ? 'maybe' : 'rejected';
      j.vet = {
        score: Number(r.fit_score) || null,
        odds: String(r.interview_odds || '').toLowerCase(),
        reason: String(r.reason || ''), angle: String(r.resume_angle || ''), risks: String(r.risks || ''),
        by, verdict: j.status === 'approved' ? 'apply' : j.status === 'maybe' ? 'maybe' : 'skip',
        // Judged without its description: says nothing about how the GPT scores a posting it can read.
        ...(badDescription(j.description) ? { blind: true } : {}),
        // What the extension expected before the verdict came in, kept for comparison.
        predicted: j.screen?.gpt ? j.screen.score : null,
        factors: factorPoints(r.factor_scores ?? r.factors),
      };
      j.vettedAt = now;
      noteVerdictDates(c, j); // a date the GPT found for the original advert is remembered for when the vacancy comes back
      n++;
    }
    scored = n;
    done.push(`${n} of ${parts.vet.length} verdicts applied`);
  }
  if (parts.model) {
    try {
      const rounds = c.model ? (c.modelRounds || 0) + 1 : 0; // how many times these rules have been rewritten
      c.model = normalizeModel(parts.model);
      c.modelAt = now;
      c.modelRounds = rounds;
      c.correctionAsks = 0;
      delete c.calib; // a correction learned for the old rules does not carry over to new ones
      newRules = true;
      done.push(`scoring model saved (${c.model.factors.length} factors)`);
    } catch (e) {
      // Unusable rules must not cost the verdicts that came in the same reply.
      if (!done.length && !parts.searches) throw e;
      done.push('the scoring rules in the reply could not be used, so the earlier ones stay');
    }
  }
  if (c.model && (newRules || (scored && by === 'gpt'))) {
    const cal = learn(c);
    changed = true;
    if (cal?.n >= 3) done.push(`predictions are off by ${cal.mae} points on average over ${cal.n} checked`);
  }
  if (changed) rescore(c);
  if (parts.searches) {
    let n = 0;
    for (const s of parts.searches) {
      const text = String(s?.text || '').trim();
      const kind = ['linkedin_ai', 'boolean', 'url'].includes(s?.kind) ? s.kind : 'boolean';
      if (!text || (kind === 'url' && !safeUrl(text))) continue;
      if (c.customSearches.some((x) => x.text === text)) continue;
      c.customSearches.push({ label: String(s.label || 'Search').slice(0, 80), kind, text, why: String(s.why || '') });
      n++;
    }
    done.push(`${n} new search${n === 1 ? '' : 'es'} added`);
  }
  return done;
}

export function applyCommand(S, m) {
  const c = S.clients.find((x) => x.id === m.clientId);
  if (!c) return '';
  const who = c.name + ': ';
  if (m.type === 'profile') return who + applyParts(c, { profile: m.payload }).join(', ');
  if (m.type === 'searches') return who + applyParts(c, { searches: m.payload }).join(', ');
  if (m.type === 'verdicts') return who + applyParts(c, { vet: m.payload }, 'brain').join(', ');
  if (m.type === 'directive') { c.directive = { text: String(m.payload), at: m.at || Date.now() }; return who + 'new directive'; }
  // Reload the extension from disk once this sync has been saved (picks up new code).
  if (m.type === 'reload') { S.sync.reloadWanted = true; return 'reloading the extension'; }
  if (m.type === 'sweep') {
    if (sweepRunning(c)) return who + 'sweep already running';
    const sw = startSweep(c);
    return who + (sw.status === 'running' ? 'LinkedIn sweep started' : sw.note);
  }
  if (m.type === 'jobs') {
    let n = 0;
    const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null && String(o[k]).trim()) return String(o[k]).trim(); return ''; };
    for (const raw of Array.isArray(m.payload) ? m.payload : []) {
      const j = {
        url: canonicalUrl(safeUrl(pick(raw, ['url', 'apply_url', 'applyUrl', 'job_url', 'direct_url', 'link', 'href']))),
        title: pick(raw, ['title', 'job_title', 'role', 'position']).slice(0, 200), company: pick(raw, ['company', 'employer', 'company_name', 'organization']).slice(0, 120),
        location: pick(raw, ['location', 'job_location', 'city']), postedText: pick(raw, ['posted', 'posted_at', 'postedAt', 'date_posted', 'posted_date', 'posting_age', 'published']),
        description: pick(raw, ['description', 'job_description', 'text', 'summary']).slice(0, 9000),
      };
      if (!j.title || !j.url) continue;
      j.postedHours = parsePosted(j.postedText);
      j.remote = /\bremote\b/i.test(j.location);
      if (findDuplicate(j, c.jobs)) continue;
      ageJob(c, j);
      c.jobs.push({ ...j, id: 'j' + Date.now().toString(36) + n, jid: 'J' + c.seq++, applicants: '', searchId: null, source: 'brain',
        capturedAt: Date.now(), screen: screenJob(j, c), status: 'captured' });
      n++;
    }
    return who + `${n} job${n === 1 ? '' : 's'} added to the queue`;
  }
  return '';
}

// One full sync: push the snapshot, pull brain commands, apply them. Returns what changed.
export async function runSync(S, force) {
  const sy = S.sync;
  const sent = [...sy.ack];
  const inbox = await syncOnce(S, force);
  sy.ack = sy.ack.filter((id) => !sent.includes(id));
  const fresh = inbox.filter((m) => !sy.applied.includes(m.id));
  const notes = [];
  for (const m of fresh) {
    try { const note = applyCommand(S, m); if (note) notes.push(note); } catch { /* a bad command is dropped, not retried */ }
    sy.applied.push(m.id);
    sy.ack.push(m.id);
  }
  sy.applied = sy.applied.slice(-300);
  sy.lastSync = Date.now();
  sy.lastError = '';
  return { count: fresh.length, notes };
}
