import { VETTING_METHOD } from './vetting.js';
// Every prompt the user copies into a client's GPT project (or into the brain LLM).
// Replies come back as JSON so the extension can import them without retyping.
import { PROFILE_SHAPE } from './profile.js';
import { GROUPS } from './playbook.js';
import { exportModel, mismatches, modelAsk, drifting, overfit, forecastsOff } from './gptmodel.js';

// "3 hours ago" was LinkedIn's label when the job was found; say so when that was a while back,
// and say why the job is older than its label when the tool knows.
function postedLine(j, now = Date.now()) {
  const waited = j.capturedAt ? (now - j.capturedAt) / 3.6e6 : 0;
  const label = waited >= 3 ? `LinkedIn's label when this tool found it ${waited < 36 ? Math.round(waited) + ' hours' : Math.round(waited / 24) + ' days'} ago` : "LinkedIn's label";
  const why = j.ageNote ? j.ageNote.charAt(0).toUpperCase() + j.ageNote.slice(1) : '';
  if (!j.postedText) return why ? `unknown (${why})` : 'unknown';
  return `${j.postedText} (${label}${why ? '. ' + why : ''})`;
}
const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n) + ' […]' : String(s || ''));

// ---------- teaching the extension how this client's GPT scores ----------
const MODEL_SHAPE = `{
  "scoring_model": {
    "thresholds": { "apply": 75, "maybe": 60 },
    "factors": [
      { "name": "Role and title fit", "weight": 25, "looks_at": "title", "default_percent": 20,
        "levels": [
          { "label": "exact target role", "percent": 100, "when": "core_title" },
          { "label": "same work under another name", "percent": 75, "match": ["phrase", "another spelling"] },
          { "label": "wrong function", "percent": 0, "match": ["sales", "recruiter"] }
        ] },
      { "name": "Industry and employer type", "weight": 20, "looks_at": "any", "default_percent": 40,
        "levels": [
          { "label": "best sector for this client", "percent": 100, "match": ["words that name it"] },
          { "label": "acceptable sector", "percent": 60, "match": ["..."] },
          { "label": "sector to stay out of", "percent": 0, "match": ["..."] }
        ] },
      { "name": "Must-have requirements", "weight": 20, "type": "count", "looks_at": "description", "full_marks_at": 60, "default_percent": 50,
        "match": ["8 to 15 phrases a job description that fits this client would contain"] },
      { "name": "Freshness", "weight": 10, "default_percent": 50,
        "levels": [
          { "label": "last 24 hours", "percent": 100, "when": "posted_within_hours:24" },
          { "label": "older than 3 days", "percent": 20, "when": "posted_over_hours:72" }
        ] }
    ],
    "hard_blockers": [
      { "label": "employer will not sponsor", "when": "sponsorship_refused" },
      { "label": "needs a licence the client does not hold", "match": ["exact phrases"], "looks_at": "description" }
    ],
    "caps": [ { "label": "what limits the score", "max_score": 45, "match": ["exact phrases"] } ],
    "adjustments": [ { "label": "small bonus or penalty", "points": 5, "match": ["exact phrases"] } ],
    "notes": "anything about your scoring that these rules cannot express"
  }
}`;

// The value of "scoring_model" on its own, for prompts whose reply carries other keys beside it.
const MODEL_MEMBER = MODEL_SHAPE.slice(MODEL_SHAPE.indexOf('"scoring_model"'), MODEL_SHAPE.lastIndexOf('}')).trimEnd();

const TESTS_HELP = `posted_within_hours:N, posted_over_hours:N, reposted, applicants_over:N,
  years_required_over:N, years_required_at_most:N, years_not_stated,
  salary_below:N, salary_at_least:N, salary_not_stated   (N is the yearly amount, digits only)
  sponsorship_refused, sponsorship_offered, sponsorship_not_mentioned,
  contract_role, permanent_role,
  remote, hybrid, onsite, no_description,
  core_title, adjacent_title, stretch_title, title_not_listed   (the title lists in the search profile below)
  in_target_location, outside_target_locations, target_company, avoid_company   (also from the search profile)`;

const DETECTION = `HOW THE TOOL DETECTS THINGS
The tool cannot read like you do. It only does plain text matching and a few built-in tests. So every level, blocker, cap and adjustment needs at least ONE of these. A rule that has both only applies when both are true:
- "match": lower-case words or short phrases that would literally appear in the job's title, company name, location or description. Give several spellings and synonyms. "sales" works; "roles that feel too commercial" does not.
- "when": one of these built-in tests (you choose the number N). Two tests joined with " and " must both hold.
  ${TESTS_HELP}
"looks_at" says where the "match" phrases are searched: title, company, location, description, details, or any. Set it on a factor, or on a single level, blocker, cap or adjustment to search somewhere else for that one.
"details" are LinkedIn's own labels on the posting, for example "Seniority level: Entry level; Employment type: Contract; Industries: Construction". Seniority is one of internship, entry level, associate, mid-senior level, director, executive.
Levels are checked top to bottom and the first one that fits wins, so put the most specific first.
"default_percent" is what the factor earns when no level fits or the posting does not say.
A factor with "type": "count" earns its points by how many of its "match" phrases the description contains; "full_marks_at" is the percent of them that earns full points. Use it for must-have requirements and skills.

RULES THAT WORK ON POSTINGS YOU HAVE NOT SEEN
My tool runs these rules on hundreds of new postings, not on the ones in this message.
- A "match" phrase must be short and common: one to three words that many postings share, such as "residential", "piling", "rail", "chartered". Never copy a sentence or a long phrase out of one posting: it will not appear in the next one.
- Every level, cap and blocker must describe a kind of posting, not one posting. A rule that would only ever fire for a single role you scored is useless to the tool: generalise it or leave it out.
- Do not add a cap just to reproduce one score. Missing an individual score by 10 to 15 points is fine. Saying nothing useful about a new posting is not.
- A rule about a missing job description is fine, but the tool only uses it for jobs it could not read, never to rank search results.`;

function profileDigest(p) {
  if (!p) return '(no search profile yet)';
  const row = (label, items) => `- ${label}: ${items?.length ? items.join('; ') : 'none'}`;
  return [row('core titles', p.titles.core), row('adjacent titles', p.titles.adjacent), row('stretch titles', p.titles.stretch),
    row('target locations', [...p.locations.map((l) => l.name), p.remote_ok ? 'remote accepted' : ''].filter(Boolean)),
    row('target companies', p.companies.target), row('companies to avoid', p.companies.avoid)].join('\n');
}

// Roles this GPT has already scored for the client: its rules have to explain them.
function scoredHistory(client, limit = 12) {
  const rows = client.jobs.filter((j) => j.vet?.by === 'gpt' && Number.isFinite(j.vet.score))
    .sort((a, b) => (b.vettedAt || 0) - (a.vettedAt || 0)).slice(0, limit);
  if (!rows.length) return '';
  return `\n\nROLES YOU HAVE ALREADY SCORED FOR THIS CLIENT\nUse them to check your weights before you answer: the rules should land within about 10 to 15 points of most of these scores, without a special rule for any single role.\n`
    + rows.map((j) => `- ${j.vet.score} (${j.vet.verdict || j.status}) | ${j.title} @ ${j.company || '?'} | ${j.location || '?'}${j.vet.reason ? ' | ' + clip(j.vet.reason, 160) : ''}`).join('\n');
}

const QUESTIONS = `1. FACTORS. What are the 5 to 9 things that move your 0-100 fit score for this client, and how many points is each one worth? (Usual ones: role and title fit, industry or sector, employer type, seniority, must-have requirements, years of experience, location and work mode, visa sponsorship or work authorisation, contract or permanent, salary, how fresh the posting is, how many have applied.) The weights must add up to 100.
2. LEVELS. Inside each factor, which situations do you tell apart, from best to worst, and what percent of that factor's points does each earn? Be concrete and complete: name the industries, the titles, the cities, the employer types, the tools. For example, for an industry factor: which sectors get 100 percent, which get 60, which get 0.
3. DEFAULT. For each factor, what percent do you give when the posting does not say, or nothing on your list applies?
4. HARD BLOCKERS. What makes you say skip whatever the rest looks like?
5. CAPS. What keeps the score low even when the rest is strong? (For example: "asks for a qualification the client does not have: never above 45".)
6. ADJUSTMENTS. Which small bonuses or penalties do you apply on top, and how many points?
7. THRESHOLDS. From what score do you say apply, and from what score maybe?`;

export function scoringPrompt(client) {
  return `I want my sourcing tool to predict the fit score YOU would give a job for my client${client.name ? ' ' + client.name : ''}, before I send that job to you. Then it only sends you roles you are likely to approve, and I stop wasting your time and mine on the rest. For that it needs your scoring written down as rules it can run by itself.

Describe how you actually score roles for this client in this project: your instructions, the résumé and preferences you hold, and the verdicts you have already given here. Do not describe how roles ought to be scored in general.

Work through these questions, then put the answers into the JSON at the end.

${QUESTIONS}

${DETECTION}

THE CLIENT'S SEARCH PROFILE IN THE TOOL
${profileDigest(client.profile)}${scoredHistory(client)}

Reply with ONE JSON code block and nothing else, in this shape (the content below is only an illustration of the format; replace all of it with your real rules for this client):

\`\`\`json
${MODEL_SHAPE}
\`\`\``;
}

// What the GPT needs in order to correct its rules: where they are off, the rules themselves,
// and the roles they predicted worst. Shared by the correction prompt and the vetting prompt.
function correctionEvidence(client, limit) {
  const cal = client.calib || {};
  const rows = mismatches(client, limit);
  const blocks = rows.map((m) => `### ${m.jid}: ${m.title} @ ${m.company || '?'} (${m.location || '?'})
You scored it ${m.actual} (${m.verdict}). Your written rules give ${m.rules}.${m.reason ? '\nYour reason: ' + clip(m.reason, 220) : ''}
What the rules counted:
${m.blocked.length ? m.blocked.map((b) => `- BLOCKER hit: ${b}`).join('\n') + '\n' : ''}${m.parts.map((p) => `- ${p.name}: ${Math.round(p.points)} of ${Math.round(p.weight)}${p.label ? ` (${p.label}${p.evidence ? ': "' + p.evidence + '"' : ''})` : ' (no level matched, default used)'}`).join('\n')}`).join('\n\n');
  const drift = (cal.drift || []).map((d) => `- ${d.name}: across ${d.n} roles you gave ${Math.abs(d.bias)} points ${d.bias > 0 ? 'more' : 'less'} than the rules do (the factor is worth ${Math.round(d.weight)})`).join('\n');
  const use = client.modelUse;
  const flat = (use?.factors || []).filter((f) => f.onDefault >= use.postings * 0.5)
    .map((f) => `- "${f.name}": no level matched for ${f.onDefault} of the ${use.postings} postings, so all of those got its default. Add short, common phrases so the tool can tell them apart.`);
  const rare = (use?.rare || []).slice(0, 14).map((r) => `- "${r.label}" (${r.kind}) matched ${r.n === 0 ? 'none' : 'one'} of them`);
  const usage = use && (flat.length || rare.length) ? `HOW YOUR RULES BEHAVE ON THE ${use.postings} POSTINGS MY TOOL HAS READ FOR THIS CLIENT\n`
    + [...flat, ...(rare.length ? ['These rules only describe the roles you had in front of you. Replace their phrases with short, common words, or drop them:', ...rare] : [])].join('\n') + '\n\n' : '';
  return `${drift ? `FACTORS THAT ARE CONSISTENTLY OFF\n${drift}\n\n` : ''}${usage}${DETECTION}

YOUR CURRENT RULES
\`\`\`json
${JSON.stringify(exportModel(client.model), null, 1)}
\`\`\`

WHERE THE RULES AND YOUR REAL SCORES DISAGREE MOST

${blocks || '(no scored roles with a description yet)'}

THE CLIENT'S SEARCH PROFILE IN THE TOOL
${profileDigest(client.profile)}`;
}
// Why the rules need rewriting, in the words sent to the GPT.
function whyCorrect(client) {
  const cal = client.calib || {};
  const off = forecastsOff(client)
    ? `For the last ${cal.forecast.n} roles you scored, the score the tool expected was off by ${cal.forecast.mae} points on average.`
    : `Across the ${cal.n || 0} roles you have really scored, those predictions are off by ${cal.maeRaw ?? '?'} points on average.`;
  const narrow = overfit(client) ? `${client.modelUse.rare.length} of your rules have matched one posting or none out of the ${client.modelUse.postings} the tool has read: they describe the roles you had in front of you, so the tool learns little about new roles from them.` : '';
  return [drifting(client) || !narrow ? off : '', narrow].filter(Boolean).join(' ');
}
const HOW_TO_CORRECT = 'For every role, work out which rule is wrong or missing: a weight that is too high or too low, a level that should have matched but its phrases do not appear in real postings, a blocker or cap you apply but never wrote down.';

// Sent when the rules have drifted from the scores the GPT really gives.
export function correctionPrompt(client) {
  const cal = client.calib || {};
  return `Earlier in this project you wrote down how you score roles for my client${client.name ? ' ' + client.name : ''}, as rules my sourcing tool runs to predict your fit score. ${whyCorrect(client)} I need the rules corrected so they explain your real scores and work on roles you have not seen.

Below are your current rules, then the roles where they were furthest from the score you actually gave, with what the rules counted for each one.

${HOW_TO_CORRECT} Then reply with the FULL corrected scoring model, not a list of changes.

${correctionEvidence(client, 8)}

Reply with ONE JSON code block and nothing else: the full corrected {"scoring_model": {...}} in the same shape as your current rules.`;
}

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

// `ask` adds a second part to the reply, so that learning how this GPT scores needs no step of
// its own (see modelAsk): 'first' asks for its scoring rules, 'correct' for corrected ones.
// Verdicts and rules then come back in one reply, which is pasted once.
export function vetPrompt(client, jobs, ask = modelAsk(client)) {
  const p = client.profile;
  const rubric = `\n${VETTING_METHOD}\n` + (p?.vetting_rubric?.length ? `\nClient-specific rules (these add to the method above):\n${p.vetting_rubric.map((r) => '- ' + r).join('\n')}\n` : '');
  const blocks = jobs.map((j) => `### ${j.jid}
Title: ${j.title}
Company: ${j.company || 'unknown'}
Location: ${j.location || 'unknown'}
Posted: ${postedLine(j)}${j.applicants ? '\nApplicants: ' + j.applicants : ''}${j.details ? '\nLinkedIn labels: ' + j.details : ''}
URL: ${j.url}
Description:
${clip(j.description, 3500) || '(not captured, judge from the title and company)'}`).join('\n\n');

  // With a scoring model, the GPT also reports its points per factor, which is what lets
  // the extension see exactly where its prediction and the real score part ways.
  const factors = client.model?.factors || [];
  const factorNote = factors.length ? `\n"fit_score" is your usual 0-100 score. Under "factor_scores" give the points you awarded for each factor of your scoring model (maximums: ${factors.map((f) => `${f.name} ${Math.round(f.weight)}`).join(', ')}). My tool compares them with its own prediction and learns from the difference.\n` : '\n"fit_score" is a 0-100 score.\n';
  const row = (pad) => [
    '{',
    `  "id": "the job id exactly as given, e.g. ${jobs[0]?.jid || 'J1'}",`,
    '  "verdict": "apply | maybe | skip",',
    '  "fit_score": 0,',
    ...(factors.length ? [`  "factor_scores": { ${factors.map((f) => `${JSON.stringify(f.name)}: 0`).join(', ')} },`] : []),
    '  "interview_odds": "high | medium | low",',
    '  "reason": "one or two sentences: the deciding factor",',
    '  "resume_angle": "what to lead with when tailoring the résumé for this role",',
    '  "risks": "gaps or screening risks, empty if none"',
    '}',
  ].map((line) => pad + line).join('\n');

  let second = '', shape;
  if (ask === 'first') {
    second = `
SECOND PART OF YOUR REPLY: HOW YOU SCORE
My sourcing tool ranks the roles it finds before it sends them to you, so that you mostly see roles you will approve. Today it ranks them with a general checklist, and that does not match how you score. So in the same reply, after the verdicts, write down how you arrive at the fit score for this client, as rules the tool can run by itself.

Describe how you actually score roles for this client in this project: your instructions, the résumé and preferences you hold, and the verdicts you have given here, including the ones in this reply. Do not describe how roles ought to be scored in general. Check the rules against the scores you give in this reply: they should land within about 10 to 15 points of most of them, without a special rule for any single role.

Work through these questions, then put the answers under "scoring_model".

${QUESTIONS}

${DETECTION}

THE CLIENT'S SEARCH PROFILE IN THE TOOL
${profileDigest(p)}${scoredHistory(client)}
`;
    shape = `Reply with ONE JSON code block and nothing else, in this shape. "results" has one entry for each job. What is shown under "scoring_model" is only an illustration of the format: replace all of it with your real rules for this client.

\`\`\`json
{
  "results": [
${row('    ')}
  ],
  ${MODEL_MEMBER}
}
\`\`\``;
  } else if (ask === 'correct') {
    const cal = client.calib || {};
    second = `
SECOND PART OF YOUR REPLY: CORRECT YOUR SCORING RULES
Earlier in this project you wrote down how you score roles for this client, as rules my sourcing tool runs to predict your fit score before it sends you a role. ${whyCorrect(client)} So in the same reply, after the verdicts, send the corrected rules.

Below are your current rules, then the roles where they were furthest from the score you actually gave, with what the rules counted for each one. ${HOW_TO_CORRECT} Put the FULL corrected scoring model under "scoring_model", not a list of changes.

${correctionEvidence(client, 4)}
`;
    shape = `Reply with ONE JSON code block and nothing else, in this shape. "results" has one entry for each job. "scoring_model" is the full corrected set of rules, in the same shape as YOUR CURRENT RULES above.

\`\`\`json
{
  "results": [
${row('    ')}
  ],
  "scoring_model": { "thresholds": {}, "factors": [], "hard_blockers": [], "caps": [], "adjustments": [], "notes": "" }
}
\`\`\``;
  } else {
    shape = `Reply with ONE JSON code block and nothing else:

\`\`\`json
[
${row('  ')}
]
\`\`\``;
  }

  return `Vet these ${jobs.length} job${jobs.length === 1 ? '' : 's'} for my client${client.name ? ' ' + client.name : ''}, using their résumé and everything you know about them in this project.

I only want roles that are apply-ready today and likely to lead to an interview. Follow the method below exactly.
${rubric}${factorNote}${second}
${shape}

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
