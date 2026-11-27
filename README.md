# Sourcing Desk

A Chrome side-panel extension for reverse recruiters. It holds a search profile per client, turns it into a daily list of searches, captures and pre-screens jobs, and runs the vetting loop with each client's GPT.

## Install

1. Open `chrome://extensions` and switch on **Developer mode**.
2. Click **Load unpacked** and pick the `extension` folder.
3. Pin the icon. Clicking it opens the panel beside whatever page you are on.

## Daily loop

1. **Client tab → Copy intake prompt.** Send it in the client's GPT project, then paste the reply back. That creates the search profile (titles, locations, exclusions, where the roles concentrate, vetting rubric).
2. **Today tab** always shows the single next move. **Searches tab** lists every search: LinkedIn last-24h links, LinkedIn AI prompts, Google X-ray of company ATS pages, other boards, target companies.
3. On a job page press **Alt+Shift+C** (or *Capture this tab*). The job is read off the page and scored against the profile, with reasons.
4. **Jobs tab → Copy vetting prompt.** Paste into the client's GPT, paste its reply back. Verdicts attach to each job by id.
5. **Copy approved as table** pastes straight into a spreadsheet tracker.
6. **Copy debrief prompt / brain brief** hands results and per-search yield to the GPT or brain model. Its JSON reply can rewrite the profile and add searches.

All data stays in the browser (`chrome.storage.local`). Use **All clients → Export backup** to keep a copy.

## Brain connector (Meta Muse)

The `connector` folder is a small server that lets Muse read every client's search and direct it. The extension pushes a snapshot of each client to it; Muse reads that through tools and queues changes (profile updates, new searches, jobs it found, verdicts, a directive), which the extension applies within about a minute while its panel is open.

Muse runs in Meta's cloud, so the server has to be on the public internet. It is built for Cloudflare Workers (free plan is enough).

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

Tools Muse gets: `list_clients`, `get_client`, `list_jobs`, `get_jobs`, `update_profile`, `add_searches`, `add_jobs`, `set_job_verdicts`, `set_directive`.

Anyone holding the token can read and change client search data, so treat it like a password. Client profiles and captured job details are stored on your Cloudflare account and are readable by Muse.

## Development

```
node tools/test.mjs        # logic tests
node tools/serve.mjs       # preview the panel at http://localhost:5178/sidepanel.html
node tools/make-icons.mjs  # regenerate icons

cd connector
npm run dev                # connector at http://127.0.0.1:8787 (token: local-dev-token)
npm test                   # end-to-end test against the running dev connector
```

## How roles are vetted

One method is used everywhere (`extension/lib/vetting.js`): the brain receives it with every `get_jobs` call, and it is included in the prompt pasted into a client's GPT. It runs six checks in order: hard blockers, whether the opening is real and fresh, requirement match, level fit, whether the résumé can tell the story, and whether it is worth the effort. Client-specific rules from the profile are applied on top.

What it is based on:

- Requirement match of about 50% gives interview odds close to a 90% match (TalentWorks analysis of 6,000+ applications, reported by CNBC and The Ladders).
- Early applicants get several times more interviews (TalentWorks, as reported by secondary sources; the exact window and multiplier vary between write-ups).
- About one in five listings is not meant to be filled; listing age and repeated reposting are the main warning signs (Greenhouse estimate, Remote Rocketship and Kickresume analyses).
- A gap in a legally required credential is real, a gap in experience is usually negotiable (career coaches Amy Everhart and Austin Belcak).
