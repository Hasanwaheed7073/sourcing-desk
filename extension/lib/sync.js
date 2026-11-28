// Two-way sync with the Sourcing Desk connector (the server the brain model talks to).
// The extension pushes a trimmed snapshot of every client and pulls the inbox of
// changes the brain queued. The extension stays the only writer of client data.
import { buildPlaybook, searchStats, GROUPS } from './playbook.js';
import { sweepSummary } from './sweep.js';
import { exportModel } from './gptmodel.js';

const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export const baseUrl = (u) => String(u || '').trim().replace(/\/+$/, '').replace(/\/(mcp|sync)$/i, '');
export const emptySync = () => ({ url: '', token: '', ack: [], applied: [], lastSync: 0, lastError: '' });

export function newToken() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function snapshot(S) {
  const day = dayOf(Date.now());
  const since = Date.now() - 14 * 864e5;
  return S.clients.map((c) => {
    const pb = buildPlaybook(c);
    const stats = searchStats(c, day);
    const todays = c.jobs.filter((j) => dayOf(j.capturedAt) === day);
    const label = Object.fromEntries(pb.map((s) => [s.id, s.label]));
    return {
      id: c.id, name: c.name, dailyTarget: c.dailyTarget, profile: c.profile, directive: c.directive || null, sweep: sweepSummary(c),
      // How the client's own GPT scores roles, and how well the extension predicts it so far.
      scoring_model: c.model ? exportModel(c.model).scoring_model : null,
      scoring_accuracy: c.model && c.calib?.n ? { real_gpt_scores_checked: c.calib.n, average_error_points: c.calib.mae, same_apply_call_percent: c.calib.agree } : null,
      today: {
        date: day,
        approved: todays.filter((j) => j.status === 'approved' || j.status === 'applied').length,
        captured: todays.length,
        maybe: todays.filter((j) => j.status === 'maybe').length,
        rejected: todays.filter((j) => j.status === 'rejected').length,
        waiting_for_vetting: c.jobs.filter((j) => j.status === 'captured' || j.status === 'sent').length,
      },
      searches: pb.map((s) => {
        const st = stats[s.id] || { runsToday: 0, captured: 0, approved: 0 };
        return { group: GROUPS.find((g) => g.key === s.group)?.title, label: s.label, kind: s.kind, query: s.kind === 'copy' ? s.text : s.url,
          run_today: st.runsToday > 0, captured: st.captured, approved: st.approved };
      }),
      jobs: c.jobs.filter((j) => j.capturedAt >= since).slice(-150).map((j) => ({
        jid: j.jid, title: j.title, company: j.company, location: j.location, postedText: j.postedText, postedHours: j.postedHours,
        applicants: j.applicants || '', linkedin_labels: j.details || '',
        url: j.url, status: j.status, capturedAt: j.capturedAt, source: j.source || 'user', found_by_search: label[j.searchId] || null,
        prescreen: j.screen ? { score: j.screen.score, verdict: j.screen.verdict, reasons: j.screen.reasons.map((r) => r.sign + ' ' + r.text),
          ...(j.screen.gpt ? { predicted_gpt_verdict: j.screen.gpt.verdict } : {}) } : null,
        vet: j.vet || null, description: String(j.description || '').slice(0, 1800),
      })),
    };
  });
}

function hash(s) {
  let a = 5381, b = 52711;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = ((a << 5) + a + c) >>> 0; b = ((b << 5) + b) ^ c; }
  return a.toString(36) + (b >>> 0).toString(36) + s.length.toString(36);
}

// One round trip: acknowledge applied commands, push the snapshot if it changed, return the inbox.
// The hash of the last pushed snapshot is kept in S.sync so the background worker,
// which restarts often, does not re-upload unchanged data. `force` always uploads.
export async function syncOnce(S, force) {
  const cfg = S.sync;
  const snap = JSON.stringify(snapshot(S));
  const h = hash(snap);
  const changed = force || h !== cfg.pushed;
  const version = typeof chrome !== 'undefined' && chrome.runtime?.getManifest ? chrome.runtime.getManifest().version : 'dev';
  const body = `{"version":"${version}","ack":${JSON.stringify(cfg.ack || [])}${changed ? `,"clients":${snap}` : ''}}`;
  let res;
  try {
    res = await fetch(baseUrl(cfg.url) + '/sync', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.token }, body, signal: AbortSignal.timeout(20000) });
  } catch { throw new Error('Could not reach the connector server'); }
  if (!res.ok) throw new Error(res.status === 401 ? 'The server rejected the token' : `Connector server replied ${res.status}`);
  const data = await res.json();
  if (changed) cfg.pushed = h;
  return Array.isArray(data.inbox) ? data.inbox : [];
}

export function museSetupMessage(url) {
  return `Please build a custom connector to my own MCP server and save it as a skill called "Sourcing Desk" so it is available in every chat.

- Server URL: ${baseUrl(url)}/mcp
- Transport: streamable HTTP
- Auth: a bearer token in the Authorization header. Ask me for it through your secure credential entry. I will not paste it in this chat.

Once connected, list the tools and call list_clients to confirm it works.

What this is: I am a reverse recruiter. I source jobs for several clients, and a browser extension called Sourcing Desk holds each client's search profile, the searches I run, the jobs I capture and the vetting results. You are the brain of that operation. When I name a client, call get_client, read which searches ran today and what they produced, and tell me exactly where to look next to reach that client's daily target of roles posted in the last 24 hours. You can also change the search yourself: update the profile, add search angles, push jobs you find into the vetting queue, record verdicts, and leave me a directive in the extension. Those changes reach the extension within about a minute.`;
}
