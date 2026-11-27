// The one vetting method used everywhere: by the brain (through the connector) and in the
// prompt pasted into a client's GPT. It turns what job-search data and well-known career
// coaches say about "should I apply to this?" into ordered checks. Sources are in the README.
export const VETTING_METHOD = `HOW TO VET A ROLE (apply these checks in order; stop at the first one that fails)

1. HARD BLOCKERS. Skip if any is true.
   - A legal or licensing requirement the client cannot meet: work authorisation or visa sponsorship, security clearance, a mandatory licence or chartership. (A gap in a credential the law or the employer truly requires is real; a gap in "years of experience" usually is not.)
   - The posting says sponsorship is not offered and the client needs it.
   - A stated salary below the client's floor.
   - Anything on the client's own deal-breaker list.

2. IS IT A REAL, FRESH OPENING? Skip reposts and evergreen ads; hold if unsure.
   - Use the ORIGINAL posting date, not a "reposted" badge. Roughly one in five listings is never meant to be filled, and listing age and repeated reposting are the strongest warning signs.
   - Warning signs: the same ad live for 30+ days, the same text reappearing, a generic description that names no team, project or manager, an agency ad that hides the employer.
   - Good signs: the role is on the employer's own careers site, posted in the last 24-96 hours, with few applicants so far. Interview odds are several times higher for early applicants.

3. REQUIREMENT MATCH. Split the posting into must-haves and nice-to-haves, then count.
   - Count only true must-haves (stated as required or essential, or repeated in the duties).
   - 50-60% or more of the must-haves met is enough to apply. Application data shows interview odds at about a 50% match are close to those at 90%, so do not demand a perfect match.
   - Under 40% is a skip. Missing one must-have that the whole job is built around is also a skip.

4. LEVEL FIT. Compare years asked for with years the client has, and the level in the title.
   - Within about two years either way is fine. Far above the client's level is a skip. Far below is a skip unless the client asked for it.

5. CAN THE RESUME TELL THIS STORY? The client's real projects, industry and tools must be an obvious answer to this employer's main problem. If the resume would need a different career to fit, skip. If it needs re-ordering and new emphasis, that is a normal tailoring job: note the angle.

6. WORTH THE EFFORT. Location or commute the client accepts, salary in range or not stated, employer type the client wants.

VERDICT
- apply: passes 1 and 2, meets 50%+ of must-haves, level fits. Missing information that the employer simply did not publish (for example salary) is a risk note, not a reason to hold.
- maybe: one specific, checkable unknown remains (for example the original posting date). Say exactly what to check.
- skip: fails 1, 2 or 4, or is under 40% on must-haves.

WHAT TO WRITE
- reason: the deciding factor in one or two sentences, including "meets X of Y must-haves" and how fresh the posting is.
- interview_odds: high (strong match, fresh, few applicants), medium, or low.
- resume_angle: what to lead with when tailoring.
- risks: the one thing most likely to get this application rejected.
- If there is no job description, do not guess: mark it maybe and say the description is missing.`;
