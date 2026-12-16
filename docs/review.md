# Review: lane request, reviewer session, lane receipt

Dori reviews lane work locally first. `dori review --lane <key>` records the lane's current tip and diff and prints
`QUEUED`. The review itself runs in its own session: `dori review <owner/repo#N> --background` opens that session,
returns at once, and the worker records a PR receipt; its verdict is recorded as the lane receipt with `dori review
<key> --attest ...`. The foreground `dori review <owner/repo#N>` still runs one reviewer in the caller's process for a
manual check. Both paths run the reviewer under the review ceiling's wall clock (2 hours; `DORI_REVIEW_TIMEOUT_MS`
overrides it for one run) and stop a reviewer that emits no output for 30 minutes as `stalled` (`DORI_REVIEW_IDLE_MS`
overrides it); a background review's worker acts sooner: 5 minutes of silence restarts the reviewer once, and a second
silence fails the job with reason `silent`, so a live process that stopped printing is never waited on until the
ceiling. The reviewer itself keeps the review ceiling (2 hours or 250000 tokens, whichever comes first; the
constants live in `src/worker-limits.ts`): at the ceiling the reviewer stops at a safe point, lists what stayed
unverified, and prints `VERDICT: BLOCK` when that could hide a HIGH or MEDIUM finding. The lane receipt schema is
additive: `patchId`,
`contentId` and `reviewedTip` are optional, and older receipts need no migration (a receipt written before `contentId`
still covers its exact tip). `--attest` itself requires a saved lane diff whose patch ids match the current `base..tip`
in both forms: `git patch-id --stable` and `--verbatim`, so a lane that commits after its review — including a commit
that changes only whitespace — cannot be attested. Once the lane receipt is CLEAR, `dori merge <key>` is the landing
path. `dori review` prints its result as `self-check passed` or `self-check blocked`, never as CLEAR; the receipt it
writes and the merge gate keep the internal verdict `CLEAR` or `BLOCK`.

Why: reviews must not run as children of the lead pane. A gate-review child keeps the lead `working`, holds its inbox
and puts review work in the human's session (Lee, 2026-11-24). A separate reviewer session keeps the lead free for
inbound. The number of concurrent reviews is limited by free memory alone (one reviewer holds 300-500 MB), never by a
clock; when free memory is below the floor every agent shares, a new review is refused with the numbers.

## The three layers

| Layer | Who runs it | Evidence |
| --- | --- | --- |
| Lane review | `dori review --lane <key>` records a request; `dori review <owner/repo#N> --background` reviews the PR in its own session, and its verdict is attested with `dori review <key> --attest` | `receipts/lane_<key>@<tip>.json`; the PR receipt under `receipts/`; `state/reviews/jobs/<job>.json` |
| Lead review | the lead reads the lane's final answer and its evidence (`dori ready`) and may read the receipt or diff | the lane's `final` entry and `lane-reviews/lane_<key>@<tip>.diff` |
| Lane merge gate | `dori merge <key>` after a CLEAR lane receipt: push, PR create/update, checks, merge commit, remote-branch delete | the lane receipt plus the PR checks (`checks=none` when the repo has no workflows) |

The lane receipt is written locally; `dori merge <key>` is the landing path that pushes the branch and opens the PR. A
lane that committed nothing closes without a receipt and without a PR.

## Layer 1: the lane review

`dori start` records the main checkout as the landing target and its current commit as the lane's immutable base
(`baseSha`), creates the lane's own worktree at `$DORI_HOME/worktrees/<key>` on branch `lane/<key>`, locks it, and opens
the lane's pane there. The lane commits and the reviewer reads that worktree; `laneRepo` resolves to it. A lane started
from a directory that is not a repository uses the harness checkout `$DORI_HOME/src` as its main checkout, as before.

`dori review --lane <key> [--model M] [--restart] [--legacy-kill]` then:

1. takes the merge-base of the recorded base and the current tip in the lane's worktree, so a moved branch still reviews
   only the lane's work;
2. refreshes the tip and saves the full diff to `lane-reviews/lane_<key>@<tip>.diff`; there is no chunking. A PR whose
   head branch is `lane/<key>` and whose head has that saved diff is reviewed from `prompts/review-lane.md` with the
   saved diff and the lane's brief, so the verdict rests on exactly the artifact `--attest` binds. Any other PR (not a
   lane branch, or no saved diff at its head) is reviewed from `prompts/review.md` with the server-rendered PR diff;
3. writes one request record and prints `QUEUED <key> <tip> <job>`; it returns at once and spawns nothing. `--model M`
   is recorded on the request for the lead's reference; the queue never runs it.

A request for the same lane and tip while one is queued prints `already queued <job> (queued)` and returns without
adding a second record. `--restart` replaces the request (a new `requestedAt`) and prints `QUEUED ... (restarted)`.
Queueing a new tip for a lane removes that lane's older-tip request, and the drain detail names the tip.
The request record is `$DORI_HOME/state/review-queue/<key>@<tip>.json`, written atomically, holding `lane`, `tip`,
`base`, `model` (when one was given), `requestedAt` and `state`. It stays `queued` until a receipt is recorded or the
lead replaces it with `--restart`; nothing expires it for its age.

### The reviewer session

The review runs in its own session, never as a `task`/subagent child of the lead pane. `dori review <owner/repo#N>
--background` opens a tab in the lead's workspace, starts the worker there, prints `REVIEW_STARTED ...` and returns.
The worker's cwd is the store root, and the caller's review path settings are forwarded as absolute paths.
The worker fetches the PR head; a lane PR (head branch `lane/<key>` with a saved diff at that head) is rendered from
`prompts/review-lane.md` with the saved lane diff and the lane's brief, and every other PR from `prompts/review.md` with
the `gh pr diff`. A lane PR never calls `gh pr diff`, so a gh diff outage cannot block it, and its prompt's base is the
base the saved diff was generated from (its request/receipt, else the lane's merge-base), not the lane's start commit. A
brief larger than 12k characters is cut in the middle but the lane contract footer `dori start` appends is kept whole.
It starts one fresh non-interactive reviewer (`omo -p`, or the configured `reviewCommand` hook), and records its answer
as a PR receipt. The PR head must equal the lane tip. The reviewer checks the change against the lane's contract (or the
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

The collector reads only the answer's last non-empty line: a reviewer that quotes
its prompt or repeats an earlier verdict higher up is not read as answering with it, and a verdict with anything still
under it is no answer at all (the reviewer is restarted once, then recorded failed). Both prompts end in
`VERDICT: <CLEAR|BLOCK>` — a placeholder, never a finished verdict line — so an echo of the instructions cannot be
mistaken for one, and the prompt says nothing may follow the verdict. When a reviewer finishes a turn with no usable
verdict, the background worker restarts it once in a fresh process and reads the bottom of that run too; a second
verdict-less turn records the job as `failed` with `no verdict after 2 attempts` and writes no receipt. A background
reviewer whose output stops growing for 5 minutes is silent: the worker stops that process and restarts it once the
same way, and a second silence records the job as `failed` with `still silent after 2 attempts` and a BLOCK receipt.
Either restart leaves `attempts: 2` on the job row, with the first attempt's error in `previousError`. A reviewer that
exits non-zero or is stopped at its deadline is not restarted: those are provider and guard failures, and they already
have their own error. A failed row also carries `failureReason`: `silent` for a second silence, `exit` for a non-zero
exit, `noverdict` for a second verdict-less turn; a deadline stop stays in `stopReason`.

`state/reviews/jobs/<job>.json` holds the job (`starting`, `running`, `done`, `failed`), the worker pid and start time,
the last output line, the bytes captured, the total deadline (`deadlineMs`, `deadlineAt`), the idle guard (`idleMs`, at
most 5 minutes for a background job), the heartbeat, the verdict or failure, `failureReason` and `previousError` on a
failed row, and the final `stopReason` (`verdict`, `timeout`, `stalled` or `killed`); the tab is
recorded separately in `<job>.session`, so the start cannot overwrite the worker's first row. The worker rewrites the row every 30 seconds and
on every output burst; `state/reviews/<job>.log` keeps the full output and is created `0600`. `dori review --list`
prints the active and recent rows (with its deadline, remaining budget, bytes, last-output age and `stopReason`) and
`dori status` adds one `REVIEW ...` line per active job. A second `--background` for the same
PR while its job is live prints `REVIEW_RUNNING ...` and starts nothing.

A start is a bounded handshake, not a review deadline: a start that never writes its running row within 60 seconds is
marked failed and its tab closed; `--background --restart` replaces only such a stuck start (a running review is
refused). The once-only slow and done notices use exclusive `<job>.slow`/`<job>.announced` markers, and terminal job
rows/logs are pruned (20 kept, 7 days; running rows are preserved). The full reviewer output is saved to
`receipts/<pr>@<sha>.review.txt` with a 64KB cap, and the receipt summary keeps the first and last 2000 characters, so
a HIGH at the top of a long transcript is not lost.

The reviewer process is bounded: `dori review` (foreground and background alike) kills it at the review ceiling's wall
clock, 2 hours (`DORI_REVIEW_TIMEOUT_MS` raises or lowers it for one run), stops it as `stalled` when it emits no output
for 30 minutes in the foreground (`DORI_REVIEW_IDLE_MS` overrides that) or for 5 minutes in the background (a shorter
`DORI_REVIEW_IDLE_MS` still wins, and the worker restarts the reviewer once instead of waiting), and writes one progress
line every 30 seconds naming the total deadline, the remaining budget, the bytes captured and the age of the last
output. A background job stopped for good is `failed`
with its `stopReason` (`timeout`, `stalled` or `killed`) and the progress line stays in its row and log; `dori review
--list` shows the same fields for a live row and the failure notice carries them. The foreground command exits non-zero
with the same reason. A stop is never a verdict and never CLEAR: the captured output is kept in
`receipts/<pr>@<sha>-<uuid>.timeout.txt` (the same 64 KB head-and-tail cap as the full
review text, so an early error is not lost), and a BLOCK receipt is written whose summary names the guard
(`stalled` or `timeout`) and lists the whole diff as `Unverified`; a stop with zero bytes of stdout says
`no output at all (0 B) — treat as unverified`. The in-flight attempt already cleared the head's receipt, so the gate
cannot read silence as CLEAR. The reason names the attempt (primary or fallback), the deadline
and the remaining budget, and whether the reviewer was actually stopped; a deadline already exhausted before the fallback
starts is reported as such, not as a kill. The deadline is a watchdog for one
reviewer process, not the reviewer's own budget: duty still never kills, shortens or fails a review for its age, and the
reviewer itself stops at the review ceiling (2 hours or 250000 tokens, whichever comes first; the token count is the
reviewer's own session count, not a harness counter). A partial review is never CLEAR, and a hook that needs longer than
the default raises `DORI_REVIEW_TIMEOUT_MS`. A review that outlives two hours (only possible with a raised deadline) is
reported to the lead once with its last output line and the log path. A dead worker is checked against the sha recorded
before the reviewer ran: if the receipt exists the job is done, and only a dead worker without that receipt fails (once,
with the log path). A recorded reviewer pid that still matches its start time is killed first. A pid whose start time
cannot be read is unknown, not dead; a record from another host is skipped. Free
memory, not a clock, decides admission: one reviewer needs about 500 MB, and a start is refused while `memFreePct < 10`
or `memFreeMb < 700`, or while the number of live reviews already equals `memFreeMb / 500`.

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

`dori duty` drains both review records at the end of each pass. For a lane request it reports `review-queued` with the
state and age; a request has no deadline and is never expired (`--restart` replaces it; `dori done --drop` removes it).
For a background review it reports `review-starting`/`review-running` with the last output line, `review-slow` once
past two hours, and `review-done`/`review-failed` when the receipt or failure lands. It never spawns a reviewer, runs
`omo -p`, fans out a session, splits a diff, writes a partial receipt, kills a reviewer for its age, or measures one
against a deadline. A request that cannot be read as a valid job is dropped so it cannot wedge the queue.

`dori done` never waits on a queued request: while a fresh request exists for the lane's current tip it refuses, naming
the attestation command. Once the receipt exists, `dori merge <key>` lands the lane. `dori status` shows
`review=queued` while the request waits.

The duty path never kills a process for its age: the reviewer watchdog above is the only age-based kill.
`--legacy-kill` (or `DORI_REVIEW_LEGACY_KILL=1`) is the explicit cleanup path for a reviewer tree an older dori
recorded: `--restart --legacy-kill` proves the recorded pid by host and OS start time, kills that tree, and refuses to
replace the request when the kill fails. Without the flag, `--restart` only replaces the record. `dori done --drop`
honors `DORI_REVIEW_LEGACY_KILL=1` when it removes a lane's queued requests.

The PR review path (`dori review <owner/repo#N>`, `--background` for the non-blocking form, and its `--attest` form) is
the reviewer-session path; it is also how a lane review runs now.

## Layer 2: the lead review

A lane reports `dori ready <key> --text ... --evidence ...`; the final answer and its evidence are what the lead judges.
The receipt from layer 1 answers "did a fresh reviewer see this exact diff and clear it", not "is the work right"; the
lead still reads the answer, the evidence and, when it matters, the diff.

## Layer 3: the lane merge gate

`dori merge <key>` checks the CLEAR lane receipt at HEAD, pushes `lane/<key>` to the lane repo's own remote (fork when
present, else origin; an upstream is refused), creates or updates the PR against `main`, refuses while PR checks are
pending or failed, merges with a merge commit, and deletes the remote branch. A repository with no configured workflows
records `checks=none` and is not refused. The `dori merge <owner/repo#N>` form remains for non-lane PRs.

A landing whose only refusal is the check gate's no-checks answer — Actions is disabled, so no check can register
while the repository still reports a workflow — can go through with an explicit, recorded waiver:
`dori merge <key> --waiver '<why CI could not run>'`. The text is stored verbatim on the lane receipt as `waiver`
(`{ text, at, pr }`), the MERGED line says `checks=waived`, `dori status` shows `review=waived` and
`dori review --list` prints a `WAIVED` line carrying the reason, and usage records `merged_waived`. A waiver never
covers a failing check, a failed `pull_request` workflow run, a missing or BLOCK receipt, or an answer the gate could
not verify: each keeps refusing with its own reason, exactly as it does without the flag. An empty or whitespace-only
`--waiver` is refused, and the PR form (`dori merge <owner/repo#N>`) refuses the flag rather than ignoring it.

There is no bundle landing mode: `dori bundle` and `dori merge --bundle` were removed, so several lanes land as several
PRs, each on its own CLEAR receipt.

## `dori done`: close and clean up after the PR lands

`dori done <key>` is the close path, not the landing path; `dori merge <key>` lands the PR. `done` refuses to close a
lane whose current tip has no CLEAR receipt (or whose receipt is a failed review):

```
lane <key> at <sha> has no review receipt; run: dori review --lane <key> to queue it, then record the reviewer verdict with dori review <key> --attest ... (or dori done --drop <key> --reason <text>)
```

A review request still queued at that tip refuses without waiting and names the attestation:

```
lane <key> at <sha>: a review request is queued (queued, requested <time>); run the review in its own session with dori review <owner/repo#N> --background, then record the verdict with dori review <key> --attest --verdict CLEAR|BLOCK --reviewer <name> --evidence <report>; ...
```

Legacy `reviewer_timeout`, `reviewer_empty` and `review_partial` receipts are failures, not passes: the lane is never
approved by a review that produced no answer. A lane that committed nothing (`base` equals `tip`) closes without a
receipt: an investigation lane has no diff to review. A lane started before this gate has no recorded base; it closes
with an explicit `(no review gate: ...)` note instead of being reviewed against a guessed base. There is no force path:
a BLOCK, a failed review or a missing receipt is resolved by reviewing again, or by
`dori done --drop <key> --reason <text>`, which closes the lane, removes its worktree and branch without landing,
records `dropped` with the reason, and never touches `main`. Before it closes the pane, `--drop` runs the same
clean-worktree preflight as `done`: a worktree with uncommitted or untracked files refuses and names every file, so a
refusal leaves the lane open and watched.

## `dori status`

Every open lane is listed, then the 30 most recently active closed ones (`done`/`dropped`) behind one summary line,
`... <n> older closed lanes; dori status --all shows the full list`; `dori status --all` prints the whole history.
Every lane's pane is placed from a single pane listing per runtime, so the table does not cost one subprocess per
record, and a closed lane is read from its record and receipts alone. An open lane whose pane is gone is printed as
`STALE <key>=<ref>: pane not found`; a pane running outside its worktree still prints `MISMATCH <key>: ...`.

Each lane row ends with `review=reviewed`, `review=queued`, `review=<verdict>` (for example `review=BLOCK`) or
`review=no receipt`, read from the receipt pinned to the lane's current tip (or one whose patch-id matches the current
`base..tip`) and the request record at that tip. `reviewed` means a CLEAR receipt covers the tip; `queued` means the lead has a request to answer; any other verdict means that
receipt refused the tip; `no receipt` means neither. A closed lane's `review=` column is read without a git call, from
the last tip its record pinned (the start commit, the `dori review` request, or the attested receipt): a closed lane can
take no new review. A receipt file that cannot be read makes the column `unreadable`, never a crash of the whole table.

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
