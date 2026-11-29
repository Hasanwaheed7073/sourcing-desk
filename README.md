# Sourcing Desk

A Chrome side-panel extension for reverse recruiters. For each client it finds roles posted in the last 24 hours, predicts the score the client's own GPT would give each one, and sends only the strongest for a verdict. The goal is the daily target of approved, apply-ready roles per client with as little manual work as possible.

## Quick start for the team

### Install (once, about 2 minutes)

1. On this repository's page press **Code → Download ZIP** and unzip it somewhere you will keep it.
2. Open `chrome://extensions` in Chrome and switch on **Developer mode** (top right).
3. Press **Load unpacked** and pick the `extension` folder from the unzipped files.
4. Pin the Sourcing Desk icon. Clicking it opens the panel beside whatever page you are on.

To update later: download the ZIP again, replace the folder, and press the reload arrow on the Sourcing Desk card in `chrome://extensions`.

### Set up a client (once per client, about 5 minutes)

Each client needs a GPT project that already holds their résumé and preferences.

1. **All clients → Add client.** On the **Client** tab paste the link to their GPT project.
2. **Build the search.** Client tab → **Copy intake prompt** → send it in the GPT project → copy the GPT's whole reply → **Paste GPT reply**. This creates the search profile: titles, locations, exclusions, target employers.
3. **Teach it the GPT's scoring.** Nothing to do. The first vetting prompt (see below) also asks the GPT how it scores, and the GPT's reply teaches the extension. From then on every job shows *"GPT would give ~82"*, the score that GPT would most likely give, with the breakdown. To have this before the first sweep, use Client tab → **Copy scoring questions** and paste the reply back.

If a teammate already set the client up, skip steps 2 and 3: they press **Share setup with a teammate** on the Client tab and send you the file, and you add it with **All clients → Import client**.

### Every day, per client

1. **Sweep.** Today tab → **Sweep now**. You must be signed in to LinkedIn in the same Chrome. It reads the last-24-hours searches in a background tab, each to its last page, ranks every result, and queues the 40 strongest with their full descriptions, how many people have applied, and LinkedIn's own labels (employment type, seniority, industry). It takes a few minutes. A role whose description could not be fetched is queued without one and tried again by the next sweep.
2. **Vet.** Jobs tab → **Copy vetting prompt** → send in the client's GPT project → copy the GPT's **whole** reply → **Paste GPT reply**. Each prompt carries the 6 strongest waiting jobs; a job without a description goes last. Repeat until the daily target is reached. The same paste also takes in the GPT's scoring rules whenever the prompt asked for them: with the first batch, and again later if the predictions drift from the GPT's real scores.
3. **Hand over.** Jobs tab → **Copy approved as table** and paste into your tracker.
4. **End of day (optional).** Client tab → **Copy debrief prompt**. The GPT's reply tightens tomorrow's search.

The **Today** tab always shows the single next move, so you can also just follow it.

All data stays in your own browser (`chrome.storage.local`). Nothing is shared between teammates unless you send a setup file. Use **All clients → Export backup** to keep a copy.

## How the score works

Without a scoring model, jobs are ranked by a general checklist (title, location, freshness, skills). That number is only a rough filter and will not match the GPT. On the first six jobs one client's real GPT scored, the checklist said 85, 85, 75, 60, 50, 50 and the GPT said 19, 54, 76, 25, 56, 63, approving none. The checklist's weights were then reset from that client's 91 vetted roles: a title on the target list was approved 10 times in 56, a title not on it 0 times in 35, so an unlisted title now ranks below every listed one and needs a matching description to be sent at all.

With a scoring model, the number is a prediction of that client's GPT:

- **The GPT writes its own rules.** It is asked for the factors behind its 0-100 fit score, the weight of each, the situations it tells apart inside each factor (which industries get full points, which get none), its hard blockers, its caps, and the scores from which it says apply or maybe. The question rides along with the first vetting prompt, so nobody has to remember a separate step.
- **The extension runs those rules on every job** using plain text matching and built-in tests: posting age, number of applicants, years of experience asked for, salary, visa sponsorship offered or refused, contract or permanent, remote or on site, LinkedIn's own labels for the posting, and the title and location lists in the search profile.
- **It knows what it does not know.** A job seen only as a search result has no description yet, so the factors that need one are counted at their default and the job keeps its best possible score. It is only dropped when even that best case cannot reach "maybe".
- **It checks itself against the real GPT.** Every time you paste verdicts, the real fit scores are compared with the predictions. From 3 real scores on, a correction is fitted and all waiting jobs are re-scored. The Client tab shows how far off the predictions are on average and how often the apply-or-not call matches.
- **The number that counts is the forecast.** How closely the rules fit the roles they were written from flatters them. The Client tab therefore also shows how far off the score *shown before sending* turned out to be, once the GPT has answered. Rules get rewritten when that is more than 12 points on average, or when the first set mostly describes the few roles the GPT had in front of it.
- **It reads the GPT's verdicts, not only its numbers.** A hard blocker makes a job a skip without changing its number, because that is what a GPT reports ("76, skip"). When a GPT states "maybe from 60" but in its real verdicts only says maybe from 78, the "likely maybe" label follows what it actually does. A verdict the GPT gave without seeing a description is not used to measure the rules.
- **Rules about a missing description never sink search results.** A GPT will write "no description: never above 25". That is true of every search result before its description is fetched, so it is only applied to jobs the tool could not read, not to decide which results are worth reading.
- **It gets its rules corrected when they have drifted.** The vetting prompt asks the GPT for its points per factor, so the extension can see which factor it gets wrong. When the real scores show the rules are off, the next vetting prompt shows the GPT its own rules with the worst mismatches and asks for corrected ones in the same reply. The first set of rules is corrected as soon as that shows; a corrected set is only questioned again after 5 new real scores. The request also tells the GPT which of its rules matched none of the postings the tool has read, because a GPT's first rules tend to quote the handful of roles it had in front of it. (**Copy correction prompt** on the Client tab does the same on its own.)
- **It reads replies as GPTs really write them.** Verdicts and rules in one block or in two, comments inside the JSON, a reply cut off half-way: whatever arrived whole is used, half a set of rules is never saved, and a broken reply can never overwrite the search profile.

Only verdicts pasted from the client's GPT are used for this. Verdicts recorded by the brain connector are kept apart.

## How roles are vetted

One method is used everywhere (`extension/lib/vetting.js`): it is in the prompt pasted into a client's GPT and the brain receives it with every `get_jobs` call. It runs six checks in order: hard blockers, whether the opening is real and fresh, requirement match, level fit, whether the résumé can tell the story, and whether it is worth the effort. Client-specific rules from the profile are applied on top.

What it is based on:

- Requirement match of about 50% gives interview odds close to a 90% match (TalentWorks analysis of 6,000+ applications, reported by CNBC and The Ladders).
- Early applicants get several times more interviews (TalentWorks, as reported by secondary sources; the exact window and multiplier vary between write-ups).
- About one in five listings is not meant to be filled; listing age and repeated reposting are the main warning signs (Greenhouse estimate, Remote Rocketship and Kickresume analyses).
- A gap in a legally required credential is real, a gap in experience is usually negotiable (career coaches Amy Everhart and Austin Belcak).

## Optional: brain connector (Meta Muse)

Not needed for the loop above. The `connector` folder is a small server that lets a brain model such as Muse read every client's search and direct it: start a sweep, read the queue, record verdicts, change the profile. With it you can say "run <client>" to Muse and come back to vetted roles.

One connector serves one person's browser. A teammate who wants the brain needs their own copy; the steps are the same.

Muse runs in Meta's cloud, so the server has to be on the public internet. It is built for Cloudflare Workers (the free plan is enough).

1. Create a free Cloudflare account, then in the `connector` folder run:
   ```
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   The deploy prints the server address, like `https://sourcing-desk.<your-name>.workers.dev`.
2. In the extension: **All clients → Brain connector**. Paste the address, press **Generate token**, then **Copy token**.
3. Give the server the same token: `npx wrangler secret put AUTH_TOKEN` and paste it when asked.
4. Press **Sync now**. The status should say Connected.
5. Press **Copy setup message for Muse** and send it to Muse. When Muse asks for the token, paste it into its secure credential prompt, and let it save the connector as a skill.

Tools the brain gets: `list_clients`, `get_client`, `list_jobs`, `get_jobs`, `run_sweep`, `update_profile`, `add_searches`, `add_jobs`, `set_job_verdicts`, `set_directive`, `reload_extension`. When a client has a scoring model, the brain receives it too, so its verdicts follow the client's GPT.

Anyone holding the token can read and change client search data, so treat it like a password and never commit it. Client profiles and captured job details are stored on your Cloudflare account and are readable by the brain model you connect.

## Things to know

- The sweep opens up to 45 LinkedIn result pages with your own signed-in account, at a human pace (deeper pages a little slower). LinkedIn ranks results by relevance, not by date, and most of them are old listings refreshed to look new; the genuinely new ones are spread through all the pages. So the first page of every search is read first, then each search page by page while it keeps bringing results not seen before, up to 12 pages a search. Measured on 2026-11-29 for one search: 1 new listing in 25 on page 1, 4 on page 4, 4 on page 8.
- **What it searches for.** The title lists in the client's profile, plus the job titles the client's GPT wrote into its own boolean search strings but not into those lists (for one client: Junior Planner, Assistant Cost Manager and five more, two of which that GPT had scored 91 and 80). A title another title already covers is left out: "Site Engineer" also finds "Graduate Site Engineer". The sweep report lists every search with its pages, results, new listings and roles added, so you can see which searches pay off.
- Job descriptions are then read from LinkedIn's public copy of each posting, without your account, one at a time (LinkedIn refuses them when they come faster) and capped at 40 per sweep. Automated browsing is against LinkedIn's terms, and reading more pages means more of it, so use it with that in mind.
- **"Posted 2 hours ago" is not the age of the job.** It is when LinkedIn last refreshed the listing. LinkedIn numbers its listings in the order they are created, so the sweep reads the real age from the number: a result labelled as hours old whose listing is more than a day and a half old is dropped, and a job already waiting is marked "listing about N days old" and scored as such. How fast the numbers grow comes from LinkedIn's own public dates: at most about 0.4 million a day in late 2026, and the extension measures its own rate once it has two days of sweeps. (Versions 0.5.3 to 0.7.0 assumed 4 million a day, taken from employer-site dates a client GPT quoted. That was ten times too fast, so listings up to about two weeks old passed as fresh.) In one Saturday-night sweep, 156 of 219 results labelled as posted within 24 hours were weeks old even by that old rate. The number alone cannot catch an old vacancy that was given a brand-new listing, so the extension also:
  - **remembers every vacancy it has seen** for three weeks (employer, title and town, read or not, about 250 a sweep). A vacancy it first saw more than a day ago is old, whatever listing it comes back under. This only catches re-listings of vacancies a sweep has come across before, so it gets better with every day of sweeps.
  - **remembers the dates the GPT finds.** When a verdict says "the original listing was published on 25 November" or "an identical advertisement was indexed three weeks ago", that date is kept, and the vacancy is dropped if it comes back.
  - **keeps ageing the jobs that wait.** "3 hours ago" was LinkedIn's label when a job was found. A job still unvetted the next day is shown as "3 hours ago when found · now 25 hours old" and scored at that age, so it no longer takes a vetting slot from that GPT's 24-hour rule. The vetting prompt tells the GPT when the label was read.
- Capturing by hand always works: on any job page press **Alt+Shift+C** (or **Capture this tab**).
- The extension never sends anything to the GPT by itself. You copy the prompt and paste the reply.

## Development

```
node tools/test.mjs             # logic tests, including a full sweep with Chrome and LinkedIn faked
node tools/test-background.mjs  # the background worker's timer tick, with a panel opening mid-sweep
node tools/serve.mjs       # preview the panel at http://localhost:5178/sidepanel.html
node tools/make-icons.mjs  # regenerate icons

cd connector
npm run dev                # connector at http://127.0.0.1:8787 (token: local-dev-token)
npm test                   # end-to-end test against the running dev connector
```

Where things live:

- `extension/lib/gptmodel.js` reads the GPT's scoring model, runs it, and learns from real verdicts.
- `extension/lib/prompts.js` holds every prompt that is copied into a GPT.
- `extension/lib/sweep.js` is the automatic LinkedIn sweep.
- `extension/lib/vacancy.js` works out how old a vacancy really is: listing numbers, the memory of vacancies seen, dates the GPT found, and the time a job has waited.
- `extension/lib/score.js` is the general checklist used until a client has a scoring model.
- `connector/src/index.js` is the brain connector (a stateless MCP server on a Cloudflare Durable Object).
