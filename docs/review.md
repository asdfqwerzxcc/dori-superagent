# Review: lane request, reviewer session, lane receipt

Dori reviews lane work locally first. `dori review --lane <key>` saves the lane's `base..tip` diff and **opens a
reviewer session** — a herdr tab of its own, exactly the model a lane uses — running `prompts/review-lane.md` with the
saved diff path. It prints `REVIEW_STARTED <key> job=<id> pane=<ref>` and returns. Duty supervises the pane: it keeps the
last screen row as progress, and when the reviewer writes `VERDICT: CLEAR|BLOCK` to `verdict.txt` duty records the
receipt and closes the pane. There is no `omo -p` reviewer and no chunking: one session reviews the whole diff in one
pass. The only non-session path is a manual `dori review <key|owner/repo#N> --attest ...`, for a review done outside
dori.

The reviewer works under the review ceiling (2 hours or 250000 tokens, whichever comes first; constants in
`src/worker-limits.ts`): at the ceiling it stops at a safe point, lists what stayed unverified, and prints
`VERDICT: BLOCK` when that could hide a HIGH or MEDIUM finding. A session that shows no new output for 30 minutes, or
whose pane dies, is `reviewer_timeout` or `reviewer_dead` — a failure record, never a pass — and duty opens **one** new
session in its place. Duty never stops a review for its age; it tells the lead once when one passes the slow mark. The lane receipt schema is additive: `patchId`, `contentId` and `reviewedTip` are optional, and older receipts need no
migration (a receipt written before `contentId` still covers its exact tip). A reviewer that leaves its verdict in
`verdict.txt` and exits is read from that file even when its pane has already closed; a pane that dies or goes silent
with no verdict is `reviewer_timeout` or `reviewer_dead`.

## The three layers

| Layer | Who runs it | Evidence |
| --- | --- | --- |
| Lane review | `dori review --lane <key>` opens a reviewer session (a herdr tab running `prompts/review-lane.md` with the saved diff); duty records its `verdict.txt` as the lane receipt | `receipts/lane_<key>@<tip>.json`; `state/reviews/jobs/<job>.json`; `state/reviews/<job>/prompt.md` + `verdict.txt` |
| Lead review | the lead reads the lane's final answer and its evidence (`dori ready`) and may read the receipt or diff | the lane's `final` entry and `lane-reviews/lane_<key>@<tip>.diff` |
| Lane merge gate | `dori merge <key>` after a CLEAR lane receipt: push, PR create/update, checks, merge commit, remote-branch delete | the lane receipt plus the PR checks (`checks=none` when the repo has no workflows) |

The lane receipt is written locally; `dori merge <key>` is the landing path that pushes the branch and opens the PR. A
lane that committed nothing closes without a receipt and without a PR.

## Layer 1: the lane review

`dori start` records the main checkout as the landing target and its current commit as the lane's immutable base
(`baseSha`), creates the lane's own worktree at `$DORI_HOME/worktrees/<key>` on branch `lane/<key>`, locks it, and opens
the lane's pane there. The lane commits and the reviewer reads that worktree; `laneRepo` resolves to it. A lane started
from a directory that is not a repository uses the harness checkout `$DORI_HOME/src` as its main checkout, as before.

`dori review --lane <key> [--model M] [--restart]` then:

1. takes the merge-base of the recorded base and the current tip in the lane's worktree, so a moved branch still reviews
   only the lane's work;
2. refreshes the tip and saves the full diff to `lane-reviews/lane_<key>@<tip>.diff`; there is no chunking. A PR whose
   head branch is `lane/<key>` and whose head has that saved diff is reviewed from `prompts/review-lane.md` with the
   saved diff and the lane's brief, so the verdict rests on exactly the artifact `--attest` binds. Any other PR (not a
   lane branch, or no saved diff at its head) is reviewed from `prompts/review.md` with the server-rendered PR diff;
3. writes the prompt and the review record and opens one reviewer session, then prints
   `REVIEW_STARTED <key> job=<id> pane=<ref>`; it returns at once. `--model M` picks the reviewer's model.

A start while a session for the same lane at the same tip is live prints `REVIEW_RUNNING <job>` and opens nothing.
`--restart` closes that pane and opens a new one (`REVIEW_RESTARTED`). Reviews run one at a time and free memory, never
a clock, decides whether one may start. The record is `$DORI_HOME/state/reviews/jobs/<job>.json` and its directory
`$DORI_HOME/state/reviews/<job>/` holds `prompt.md` (the rendered brief), `pr.diff` (the saved diff) and, once the
reviewer decides, `verdict.txt`.

### The reviewer session

The review runs in its own session, never as a `task`/subagent child of the lead pane: `dori review --lane <key>` or
`dori review <owner/repo#N>` opens a tab, starts the reviewer there, prints `REVIEW_STARTED ...` and returns.
The reviewer's cwd is its review directory, and a lane PR is reviewed from the saved lane diff and the lane's checkout.
A lane PR (head branch `lane/<key>` with a saved diff at that head) is rendered from
`prompts/review-lane.md` with the saved lane diff and the lane's brief, and every other PR from `prompts/review.md` with
the `gh pr diff`. A lane PR never calls `gh pr diff`, so a gh diff outage cannot block it, and its prompt's base is the
base the saved diff was generated from (its request/receipt, else the lane's merge-base), not the lane's start commit. A
brief larger than 12k characters is cut in the middle but the lane contract footer `dori start` appends is kept whole.
It starts one interactive reviewer session (there is no `omo -p` path) which prints `VERDICT: CLEAR|BLOCK` on its pane
and writes it to `verdict.txt`; duty turns either into the PR receipt, or the lane receipt through the attest binding. The PR head must
equal the lane tip. The reviewer checks the change against the lane's contract (or the
PR's stated goal): correctness, regressions, missing tests for changed behaviour, security (secrets, injection, unsafe
shell use) and scope creep; style nits a formatter would fix are ignored. A numbered requirement (`rN`) with no change
or evidence behind it is HIGH unless the lane marked it `handed-off` with the recipient, and a new path, URL, repository
or dependency with no reachability evidence is HIGH.

A D3+ change on the flash/default path (`DIFFICULTY: D3|D4` in the brief, or an `## Invariants` section, with no high
category named) needs one failing-first test per invariant, the output that test produced on the pre-fix code, and the
test's name with both outputs in the report; a change without that is HIGH. For `deep-high`, `ultrabrain` and
`architect` the check is the outcome only: the invariants are documented and each is covered by a test, and a missed
failing-first step is not a finding.

The missing-evidence rule counts a skipped or todo test, an empty test body, a test that only calls the code without
asserting and an assertion that cannot fail (a constant predicate, a try/catch that swallows, a test that only prints)
as **no evidence**: on the flash/default path a D3+ change that rests on such tests is HIGH, and on a high category an
invariant whose only coverage is such a test is uncovered and therefore HIGH, while a stub test that is not
load-bearing is a note. `prompts/review.md`, `prompts/review-lane.md` and `prompts/lane-footer.md` carry the same
rule; `docs/workflow.md` mirrors it.

Each finding names its severity (HIGH/MEDIUM/LOW), the named reason below when one fits, the `file:line`, the problem
and the fix. A `file:line` or a command the reviewer ran is a citation; an inferred reason is labelled `inference`, and
where the brief, commit message or PR does not say why, the report says `record is silent`. The report lists every
command with its exit code (`none run` when there are none) and what it could not verify under `Unverified`. A partial
review is never CLEAR: when an unverified area could hide a HIGH or MEDIUM finding, the verdict is BLOCK.

The five named reasons:

| Reason | Trigger |
| --- | --- |
| **Numeric claims** | A number with no method, limiter or run count. |
| **Blast radius** | No what-else-breaks or safety proof, or an unstated module, wire format, flag or consumer. |
| **Prose** | AI tells, or mixed documentation modes (tutorial, how-to, reference, explanation); MEDIUM, and a docs-only change blocks. |
| **Runtime evidence** | A mock, an older build or an inferred value instead of the running app or command at head. |
| **Repeat finding** | The same finding again with no automated check added; a third occurrence without one is a BLOCK. |

All but Prose are HIGH. The final line is exactly `VERDICT: CLEAR` (no HIGH or MEDIUM finding) or `VERDICT: BLOCK` (at
least one). LOW notes on a CLEAR review make the `CLEAR/NOTES` outcome; the merge gate reads only CLEAR/BLOCK, so a note
never blocks and a HIGH or MEDIUM finding never clears. `prompts/review.md` and `prompts/review-lane.md` are the source
of truth.

`state/reviews/jobs/<job>.json` holds the job (`starting`, `reviewing`, `done`, `failed`), the pane's ref, the review
directory, the prompt and diff paths, the last screen row, the verdict or the failure and its `stop`, the `superseded`
marker a restart or a moved tip leaves, and the retry links.
`dori review --list` prints the active and recent rows and `dori status` adds one `REVIEW ...` line per active job. A
second start for the same lane tip or PR head while a session is live prints `REVIEW_RUNNING ...` and opens nothing.

A start is a bounded handshake, not a review deadline: a session that never reports a pane within 60 seconds is marked
failed with `reviewer_dead`. The once-only slow and announced notices use exclusive `<job>.slow`/`<job>.announced`
markers, and terminal rows are pruned (20 kept, 7 days; running rows are preserved).

The reviewer is a supervised session, so duty never kills it for its age. Duty watches the pane on every pass: a review
past the slow mark (the review ceiling's wall clock, 2 hours) is reported to the lead once and left running, and a pane
that shows no new output for 30 minutes (`REVIEW_STALL_MS`) is `reviewer_timeout` while a pane that closes without a
verdict is `reviewer_dead`. Either failure writes a non-CLEAR receipt for a lane and opens exactly one new session in its
place (`review-retried`); a PR failure has no receipt to write and only clears the head. A session that never reports a
pane within 60 seconds (`REVIEW_LAUNCH_MS`) is a failed launch, not a slow review. The reviewer's own ceiling (2 hours
or 250000 tokens, whichever comes first; the token count is the reviewer's own session count, not a harness counter) is
where it stops at a safe point and lists what stayed unverified. There is no watchdog for one reviewer process, no
`DORI_REVIEW_TIMEOUT_MS`/`DORI_REVIEW_IDLE_MS` override, no fallback attempt and no captured `.timeout.txt`: a stall or
a death is a failure record plus the one retry, never a partial pass.

The reviewer prints its `VERDICT:` line on the pane and duty reads it there before the file. A verdict that was printed
is never lost because `verdict.txt` was not written, not found, or written to an unexpected path; the file
(`<dir>/verdict.txt`, or the recorded `verdictAt` when the reviewer saved beside its own checkout) is the second source.
The pane carries omo's one-column transcript gutter (` VERDICT: CLEAR`), which duty strips before scanning, so the
reviewer's own column is what decides while an example the reviewer indented further or put in a list still never does.
The attempt clears the receipt at the head as soon as the head is known, before any gh or git call the plan needs, and
again if that plan fails, so neither a failed re-review nor a plan that cannot produce its diff leaves an earlier CLEAR
merge-eligible. A lane is cleared at its tip and again for the exact patch once its diff identity is known.
Free memory, not a clock, decides admission: one reviewer needs about 500 MB, and a start is refused while
`memFreePct < 10` or `memFreeMb < 700`, or while the number of live reviews already equals `memFreeMb / 500`.

A restart (`--restart`) or a lane that moved to a new tip supersedes the live job: its pane is closed and its row is
marked `superseded`, not failed. A superseded job is never announced to the lead as a failure and never opens a retry,
so a newer session never races a duplicate reviewer.

The lead records the answer as the lane receipt:

```
dori review <key> --attest --verdict CLEAR|BLOCK --reviewer <name> --evidence <report> [--evidence ...] [--summary <text>]
```

`--evidence` is required: name the report, task id, path or URL the verdict rested on. The receipt carries the verdict,
base, tip, brief path, reviewer name, time, summary and the evidence links, plus both identities of the reviewed diff —
`patchId` (`git patch-id --stable`) and `contentId` (`--verbatim`, whitespace included) — and the `reviewedTip` (with
`reviewedBase`, the base that saved diff came from, when the receipt lands at a rebased tip). `--attest` refuses unless
a saved review diff (`lane-reviews/lane_<key>@<tip>.diff`) matches the current `base..tip` in both ids: the exact tip,
or an older saved diff whose ids are the same. A commit after the review changes the ids and is refused; an edit that
changes only whitespace moves `contentId` and is refused too, even though `--stable` would ignore it. A rebase that
leaves the diff unchanged (context included) keeps the receipt valid and records the older `reviewedTip`; a rebase that
changes context or content needs a new review. When the base a saved diff was generated from is recorded (its request,
the receipt at that tip, or a receipt's `reviewedBase`), `--attest` regenerates the diff from git and refuses a file
that is not the diff git produces. A saved diff whose base is not recorded anywhere and whose range git cannot
reproduce is refused as unverified, never accepted by id alone. The saved diff is local evidence, not authenticated:
the reviewer's `--evidence` link is the audit trail. The gate takes a BLOCK for the same patch first, then the exact
tip, then the newest same-patch receipt. A legacy **CLEAR** without `contentId` covers only its exact tip, but a legacy
**BLOCK** without one cannot name the whitespace variant it saw, so it blocks every whitespace variant of that
`patchId` until a review lands a different patch (or the lane is dropped); it is never hidden by a later CLEAR.

A git failure while reading or hashing the lane's range is not “no diff”: the gate throws the error and keeps the lane
open (`dori status` shows `review=unreadable`). The same applies to a git that does not support `patch-id --verbatim`:
it is named in the refusal and the lane is not approved until git is upgraded or the work is re-reviewed on a runner
that supports it.

A lane whose `base..tip` is empty or net-zero has no patch to review: `dori review --lane` and `--attest` refuse it with
that reason. Without an exact receipt (which still gates its tip), close such a lane with `dori done --drop <key>
--reason <text>`.

### What duty does

`dori duty` drains every review session at the end of each pass. It reports `review-starting`/`review-running` with the
last screen row, `review-slow` once past two hours, and `review-done`/`review-failed` when the receipt or failure lands.
The verdict is read off the pane's text first and `verdict.txt` second; the receipt is recorded and the pane closed. A
pane silent for 30 minutes or gone is `reviewer_timeout` or `reviewer_dead` and one new session follows
(`review-retried`); a superseded job (a restart, a moved tip) is closed quietly, with no failure notice and no retry.
Duty never kills a review for its age, never runs `omo -p`, never splits a diff, and never writes a partial receipt. A
record that cannot be read is dropped.

`dori done` never waits on a live review: while a reviewer session covers the lane's current tip it refuses, naming that
job. Once the receipt exists, `dori merge <key>` lands the lane. `dori status` shows `review=reviewing` while it runs.

The duty path never kills a review for its age. `dori done --drop` closes a dropped lane's reviewer pane before it
removes the worktree, and records the review `reviewer_dead`.

## Layer 2: the lead review

A lane reports `dori ready <key> --text ... --evidence ...`; the final answer and its evidence are what the lead judges.
The receipt from layer 1 answers "did a fresh reviewer see this exact diff and clear it", not "is the work right"; the
lead still reads the answer, the evidence and, when it matters, the diff.

## Layer 3: the lane merge gate

`dori merge <key>` checks the CLEAR lane receipt at HEAD, pushes `lane/<key>` to the lane repo's own remote (fork when
present, else origin; an upstream is refused), creates or updates the PR against `main`, refuses while PR checks are
pending or failed, merges with a merge commit, and deletes the remote branch. A repository with no configured workflows
records `checks=none` and is not refused. The `dori merge <owner/repo#N>` form remains for non-lane PRs.

### The bundle path: several lanes, one PR

A bundle is explicit mode, not the default landing path: `dori bundle open <id> --title T` and `dori bundle add <id>
<lane>...` record members, and `dori bundle land <id>` builds `bundle/<id>` and opens one PR for all of them. Each lane
keeps its own receipt: `add` admits a lane only while its receipt is CLEAR and covers the current `lane/<key>` head (the
exact tip or the same `patchId`+`contentId`), and the bundle record (`state/bundles/<id>.json`) keeps only
`{lane, sha, verdict, reviewer}` per member, never a copy of the receipt. The bundle PR carries the gate verdict: a
reviewer records it in `receipts/` against the bundle PR's head with `dori review <owner/repo#N> --attest ...`, and
`dori merge <owner/repo#N> --bundle <id>` decides on that PR. A CLEAR receipt at the bundle head satisfies the review
dimension by itself; otherwise the gate re-reads every recorded member receipt at the sha it was admitted on, refuses a
member that moved or is no longer CLEAR, and then applies the shared check gate.

## `dori done`: close and clean up after the PR lands

`dori done <key>` is the close path, not the landing path; `dori merge <key>` lands the PR. `done` refuses to close a
lane whose current tip has no CLEAR receipt (or whose receipt is a failed review):

```
lane <key> at <sha> has no review receipt; run: dori review --lane <key> to open a reviewer session (or dori done --drop <key> --reason <text>)
```

A review still running at that tip refuses without waiting and names the session:

```
lane <key> at <sha>: a review is running in <ref> (job <id>); duty writes the receipt when its verdict line arrives, then run dori done <key> again (or dori done --drop <key> --reason <text>)
```

A `reviewer_timeout` or `reviewer_dead` receipt — and the legacy `reviewer_empty` and `review_partial` — is a failure,
not a pass: the lane is never
approved by a review that produced no answer. A lane that committed nothing (`base` equals `tip`) closes without a
receipt: an investigation lane has no diff to review. A lane started before this gate has no recorded base; it closes
with an explicit `(no review gate: ...)` note instead of being reviewed against a guessed base. There is no force path:
a BLOCK, a failed review or a missing receipt is resolved by reviewing again, or by
`dori done --drop <key> --reason <text>`, which closes the lane, removes its worktree and branch without landing,
records `dropped` with the reason, and never touches `main`. Before it closes the pane, `--drop` runs the same
clean-worktree preflight as `done`: a worktree with uncommitted or untracked files refuses and names every file, so a
refusal leaves the lane open and watched.

## `dori status`

Each lane row ends with `review=reviewed`, `review=reviewing`, `review=<verdict>` (for example `review=BLOCK`) or
`review=no receipt`, read from the receipt pinned to the lane's current tip (or one whose patch-id matches the current
`base..tip`) and the live review job at that tip. `reviewed` means a CLEAR receipt covers the tip; `reviewing` means a
reviewer session is live at the tip and no receipt has landed yet; any other verdict means that receipt refused the tip;
`no receipt` means none.

## Limits

Each lane commits in its own worktree on branch `lane/<key>`, so `base..tip` is the lane's own history: another lane
cannot add to it, and a lane cannot dirty the main checkout. `dori done` checks the tree is clean, closes the pane,
verifies `main` already contains the lane branch from the PR merge (or fast-forwards it as a legacy local fallback when
`main` still sits at the recorded base), then removes the worktree and the local branch. If `main` moved without the
lane, `done` refuses with `main moved: rebase required` and keeps both; `dori done --drop <key> --reason <text>` removes
them without landing a PR. A LOST lane keeps its tree and branch for inspection until it is dropped; a retry under its
key reuses that tree, closes a pane that came back, and keeps the lost record under `state/lane-history/`.
`dori worktrees list` names every lane tree with its lane status and orphan reason, `dori worktrees prune` removes
orphan trees and their branches (naming a dirty tree and leaving it, never forcing), and `dori status` adds one
`WORKTREES <n> orphan` line when any exist. Receipts and diffs are per lane key and per tip commit, so they never
collide.
