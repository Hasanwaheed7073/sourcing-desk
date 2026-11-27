import { VETTING_METHOD } from './vetting.js';
// Every prompt the user copies into a client's GPT project (or into the brain LLM).
// Replies come back as JSON so the extension can import them without retyping.
import { PROFILE_SHAPE } from './profile.js';
import { GROUPS } from './playbook.js';

const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n) + ' […]' : String(s || ''));

export function intakePrompt(client) {
  return `You are the job-search strategist for my client${client.name ? ' ' + client.name : ''}. I am their reverse recruiter. Every day I source roles posted in the last 24 hours that they can apply to immediately and realistically get interviews for. My target is ${client.dailyTarget}+ such roles per day.

Using everything in this project (résumé, intake notes, preferences, earlier chats), build the SEARCH PROFILE that my sourcing tool will use to generate searches and pre-screen jobs.

Rules:
- Base every field on the client's real experience. If something is unknown, leave it empty rather than guessing.
- Titles must be the exact wording employers use in postings, not résumé phrasing. Include the alternate names the same job is posted under.
- "title_exclude" are single words or short phrases that, when found in a job title, mean it is the wrong role or wrong level.
- "red_flag_phrases" must be literal phrases that appear in job descriptions (they are string-matched).
- For "market_intel", think about where roles for THIS profile actually concentrate in the client's areas: which metros and sub-markets, which kinds of employers, which niche boards or ATS pages. Be specific to their industry and level.
- "linkedin_ai_prompts" are natural-language requests for LinkedIn's AI job search. Each should cover a different angle (title cluster, location, industry, skills-led) and ask for roles posted in the past 24 hours.
- "vetting_rubric" lists the checks that decide whether a role is apply-ready and interview-likely for this client.

Reply with ONE JSON code block and nothing else, in exactly this shape:

\`\`\`json
${PROFILE_SHAPE}
\`\`\``;
}

export function vetPrompt(client, jobs) {
  const p = client.profile;
  const rubric = `\n${VETTING_METHOD}\n` + (p?.vetting_rubric?.length ? `\nClient-specific rules (these add to the method above):\n${p.vetting_rubric.map((r) => '- ' + r).join('\n')}\n` : '');
  const blocks = jobs.map((j) => `### ${j.jid}
Title: ${j.title}
Company: ${j.company || 'unknown'}
Location: ${j.location || 'unknown'}
Posted: ${j.postedText || 'unknown'}${j.applicants ? '\nApplicants: ' + j.applicants : ''}
URL: ${j.url}
Description:
${clip(j.description, 3500) || '(not captured, judge from the title and company)'}`).join('\n\n');

  return `Vet these ${jobs.length} job${jobs.length === 1 ? '' : 's'} for my client${client.name ? ' ' + client.name : ''}, using their résumé and everything you know about them in this project.

I only want roles that are apply-ready today and likely to lead to an interview. Follow the method below exactly.
${rubric}
Reply with ONE JSON code block and nothing else:

\`\`\`json
[
  {
    "id": "the job id exactly as given, e.g. ${jobs[0]?.jid || 'J1'}",
    "verdict": "apply | maybe | skip",
    "fit_score": 0,
    "interview_odds": "high | medium | low",
    "reason": "one or two sentences: the deciding factor",
    "resume_angle": "what to lead with when tailoring the résumé for this role",
    "risks": "gaps or screening risks, empty if none"
  }
]
\`\`\`

JOBS

${blocks}`;
}

function resultsDigest(client, days = 3) {
  const since = Date.now() - days * 864e5;
  const recent = client.jobs.filter((j) => j.capturedAt >= since);
  const line = (j) => `- ${j.title} @ ${j.company || '?'} (${j.location || '?'})${j.vet?.reason ? ' — ' + j.vet.reason : ''}`;
  const pick = (statuses) => recent.filter((j) => statuses.includes(j.status)).slice(0, 25).map(line).join('\n') || '- none';
  return `Approved:\n${pick(['approved', 'applied'])}\n\nMaybe:\n${pick(['maybe'])}\n\nRejected by vetting:\n${pick(['rejected'])}`;
}

function yieldDigest(playbook, stats) {
  const rows = playbook.map((s) => ({ s, st: stats[s.id] })).filter((r) => r.st && (r.st.captured || r.st.runsToday));
  if (!rows.length) return '- no searches run yet';
  return rows.map(({ s, st }) => `- [${GROUPS.find((g) => g.key === s.group)?.title}] ${s.label}: ${st.captured} captured, ${st.approved} approved`).join('\n');
}

const COMMANDS = `You can change what my sourcing tool does by replying with ONE JSON code block. Any of these keys is optional:

\`\`\`json
{
  "profile": { "...": "the full updated search profile, same shape as the current one" },
  "add_searches": [
    { "label": "short name", "kind": "linkedin_ai | boolean | url", "text": "the prompt, boolean string or https URL", "why": "what this angle should surface" }
  ]
}
\`\`\``;

export function refinePrompt(client, playbook, stats) {
  return `Debrief on the job search for my client${client.name ? ' ' + client.name : ''}. Below are the search profile my sourcing tool is using, the results from the last 3 days, and how each search performed.

Work out what is producing approved roles and what is wasting time, then improve the search:
- tighten or widen titles based on what got approved versus rejected
- add "title_exclude" words and "red_flag_phrases" for the rejection patterns you see
- add employers, hubs or niche boards that the approved roles point to
- rewrite the LinkedIn AI prompts that are not producing
- add up to 5 new search angles I have not tried

${COMMANDS}

Return the FULL updated profile under "profile" (not a diff), and new angles under "add_searches".

CURRENT PROFILE
\`\`\`json
${JSON.stringify(client.profile, null, 1)}
\`\`\`

RESULTS, LAST 3 DAYS
${resultsDigest(client)}

SEARCH PERFORMANCE (all time)
${yieldDigest(playbook, stats)}`;
}

export function brainBrief(client, playbook, stats, today) {
  const p = client.profile;
  const searches = GROUPS.map((g) => {
    const rows = playbook.filter((s) => s.group === g.key);
    if (!rows.length) return '';
    return `${g.title}:\n` + rows.map((s) => {
      const st = stats[s.id] || { runsToday: 0, captured: 0, approved: 0 };
      return `- ${s.label} | run today: ${st.runsToday ? 'yes' : 'no'} | captured ${st.captured} | approved ${st.approved}`;
    }).join('\n');
  }).filter(Boolean).join('\n\n');

  return `You are the brain of my sourcing operation. I am a reverse recruiter; I source jobs for clients and a separate GPT vets each role against the client's résumé. A browser extension ("Sourcing Desk") holds each client's search profile, generates the searches I run, captures jobs and tracks results. You direct the search: tell me where to look next and adjust the extension through the JSON commands at the bottom.

CLIENT: ${client.name}
Daily target: ${client.dailyTarget} approved roles, each posted within the last 24 hours.

TODAY SO FAR
- Approved: ${today.approved} of ${client.dailyTarget}
- Captured, waiting for vetting: ${today.pending}
- Captured today in total: ${today.captured}
- Rejected today: ${today.rejected}

SEARCH PROFILE
\`\`\`json
${p ? JSON.stringify(p, null, 1) : '(no profile yet)'}
\`\`\`

SEARCHES IN THE EXTENSION
${searches || '- none yet'}

RECENT RESULTS
${resultsDigest(client)}

WHAT I NEED FROM YOU
1. Read the numbers and tell me the 3 highest-value moves for the next hour, in order.
2. Name where roles for this client are most likely hiding that my current searches miss (employers, sub-markets, alternate titles, niche sources).
3. If the search should change, include the commands.

${COMMANDS}`;
}
