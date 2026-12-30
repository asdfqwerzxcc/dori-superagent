# Review: one command, fresh reviewer, lane receipt

Dori reviews lane work with one command: `dori review <key>` (also spelled `dori review --lane <key>`). It resolves
the lane's `base..tip`, hashes the diff with `git patch-id --stable` (`patchId`) and `--verbatim` (`contentId`), clears
any earlier CLEAR receipt covering that tip and patch, saves the reviewed diff to
`lane-reviews/lane_<key>@<tip>.diff`, runs one fresh non-interactive reviewer pinned to that exact tip, re-checks the
tip and diff when the reviewer returns, and writes `receipts/lane_<key>@<tip>.json` itself. There is no queue request
or separate manual attestation on the default path. The command prints `REVIEW <key> tip=<tip> self-check passed` or
`self-check blocked`, never the word CLEAR: the receipt and the merge gate keep the internal verdict `CLEAR` or
`BLOCK`. `dori review <owner/repo#N>` is the PR form of the same reviewer engine and verdict contract: one fresh
reviewer pinned to the PR head, with a PR receipt written by the command.

A lane tip that commits while the reviewer is running is stale: the command refuses with `moved during review`, writes
neither an old-tip nor a new-tip receipt, and asks for `dori review <key>` again. The receipt keeps both patch ids so a
rebase that leaves the diff identical still covers the rebased tip, while a whitespace-only edit changes `contentId`
and is refused.

Why: reviews must not run as `task`/subagent children of the lead pane. A gate-review child keeps the lead `working`,
holds its inbox and puts review work in the human's session. The default lane review is synchronous; a non-default
background PR review is async and limited by free memory alone, never by a clock.

## Commands

| Command | What it does | Evidence |
| --- | --- | --- |
| `dori review <key> [--model M]` | default lane review (alias `--lane <key>`): fresh reviewer at the lane `base..tip`, receipt written by the command | `receipts/lane_<key>@<tip>.json`, `lane-reviews/lane_<key>@<tip>.diff` |
| `dori review <owner/repo#N> [--model M]` | PR review: fresh reviewer at the exact PR head, PR receipt | `receipts/<owner__repo_N>@<sha>.json` |
| `dori review <owner/repo#N> --background [--restart]` | non-default PR option: open the review in its own session and return | `state/reviews/jobs/<job>.json` and the PR receipt |
| `dori review --job <id> \| --list` | background PR worker and listing | `state/reviews/` |
| `dori review --sweep-sandboxes [--apply]` | report or remove leftover review sandboxes | `state/reviews/orphan-sandboxes.txt` |
| `dori merge <key>` | lane gate: CLEAR lane receipt covering HEAD, push, PR, checks green or none, merge commit, branch delete | lane receipt + PR checks |
| `dori merge <owner/repo#N>` | PR gate: CLEAR PR receipt at that head + green checks/workflows | PR receipt + checks |

`--attest`, the lane queue (`review --lane` as a request-only command with `--restart`/`--legacy-kill`) and
`merge --waiver` were removed; invoking them is refused with a message naming the replacement. `dori done <key>` and
`dori merge <key>` ask for `dori review <key>`; the status column has no `queued` or `waived` state.

## The lane review

`dori start` records the main checkout as the landing target and its current commit as the lane's immutable base
(`baseSha`), creates the lane's own worktree at `$DORI_HOME/worktrees/<key>` on branch `lane/<key>`, locks it, and opens
the lane's pane there. `dori review <key>`:

1. takes the merge-base of the recorded base and the current tip in the lane's worktree, so a moved main still reviews
   only the lane's own work;
2. computes the full `base..tip` diff and both patch ids; a failed git read, an empty or net-zero diff, or a git without
   `patch-id --verbatim` is refused with its own reason and writes no receipt;
3. under the review lock, clears earlier CLEAR receipts covering this tip or this patch, saves
   `lane-reviews/lane_<key>@<tip>.diff`, and renders `prompts/review-lane.md` with the lane's capped contract, the diff,
   and the diff path;
4. runs one fresh reviewer (below) pinned to `tip`; a timeout after the reviewer spawned re-checks the lane and records a
   BLOCK lane receipt with the diff listed as unverified (refreshing `lane.tipSha`) unless the lane moved, and any other
   failed or missing verdict leaves no receipt;
5. re-checks that the lane's tip and base and both patch ids did not change while the reviewer ran; if they did, it
   refuses as stale and writes no receipt; otherwise it writes the lane receipt and updates `lane.tipSha`. The re-check
   and receipt write run under the same review lock, so a concurrent review cannot start between them.

The receipt carries `lane`, `verdict`, `base`, `tip`, `patchId`, `contentId`, `reviewedTip` (the exact reviewed tip),
the brief path, `reviewer` (`default`, a model name, `hook`, or a fallback label), `at`, and `summary` (the first and
last 2000 characters of the reviewer output). The full reviewer output is saved as
`receipts/lane_<key>@<tip>.review.txt` with a 64 KB cap. The saved diff is local evidence; the reviewer output is the
audit trail.

### Patch-id binding

The gate takes a BLOCK for the same patch first, then the exact tip, then the newest same-patch receipt with the same
`contentId`. Both `patchId` (`--stable`, whitespace-insensitive) and `contentId` (`--verbatim`, whitespace-sensitive)
are recorded. A rebase that leaves the diff identical keeps the CLEAR receipt valid for the new tip; a whitespace-only
edit moves `contentId` and is not covered; a changed patch is not covered. A legacy CLEAR without `contentId` covers
only its exact tip; a legacy BLOCK without one blocks every whitespace variant of that `patchId` until a review lands a
different patch or the lane is dropped. A same-patch BLOCK is never replaced by a CLEAR at another or the same tip.

A git failure while hashing the lane range is not "no diff": the gate throws and keeps the lane open (`dori status`
shows `review=unreadable`). A git without `patch-id --verbatim` is refused by name and the lane is not approved until
git is upgraded or the work is re-reviewed where it is supported.

### The reviewer engine and executor

Both lane and PR reviews call the same fresh-review engine. The default executor starts `omo -p --no-session --tools
read,grep,find,ls,bash` with the rendered prompt on stdin, in a throwaway sandbox holding `pr.md` (the brief for a lane,
the PR title/body for a PR), `pr.diff` (the same diff) and `repo/` at the exact reviewed commit. The lane sandbox is
built by fetching the local lane checkout at `tip` (the worktree may be unpushed); the PR sandbox fetches the PR head
from GitHub. The sandbox strips GitHub tokens and the `gh` binary from the reviewer environment, and removes itself
afterwards (with orphan recording and sweep if removal is deferred). `node_modules` is linked from the project rather
than copied. Built-in reviewers also get a persistent shared Cargo target directory at
`$DORI_HOME/review-cache/<repo-key>/cargo-target` (a sanitized repository key plus a short hash), exported as
`CARGO_TARGET_DIR`; PR reviews key by `owner/repo`, lane reviews by the lane's main checkout. The cache lives outside
every sandbox and is never removed by sandbox cleanup or the orphan sweep, so later Rust reviews reuse compiled
dependencies; concurrent reviewers of the same repository share it via Cargo's own target-directory lock. The rest of
the reviewer environment keeps its credential and `gh` stripping unchanged.

`hooks.reviewCommand` in `$DORI_HOME/config.json` is the executor option: an argv template that replaces the built-in
reviewer for both PR and lane reviews, so an operator can run a test-running reviewer or a remote reviewer. It gets
the rendered prompt as `{text}` plus the target variables: `{key}`, `{base}`, `{tip}`, `{brief}`, `{diff}`, `{diffPath}`,
`{checkout}` and `{sha}` for a lane; `{pr}`, `{repo}`, `{number}`, `{sha}`, `{diff}` and `{title}` as applicable for a
PR. It must print a column-zero `VERDICT: CLEAR` or `VERDICT: BLOCK` line as its last non-empty line, like the built-in
reviewer. The expanded argv must stay under 30,000 characters (put `{text}`/`{diff}` on stdin or in a file rather than
argv when large). `reviewModel` sets the default model; `reviewFallbackModel` gives one retry of the built-in reviewer
when the first attempt prints no verdict. A hook keeps the operator's own environment and gets no sandbox.

### The review contract

`prompts/review-lane.md` and `prompts/review.md` are the source of truth. The reviewer checks the change against the
lane contract (or the PR's stated goal): correctness, regressions, missing tests for changed behaviour, security issues
(secrets, injection, unsafe shell use) and scope creep; style nits a formatter would fix are ignored. A numbered
requirement (`rN`) with no change or evidence behind it is HIGH unless the lane marked it `handed-off` with the
recipient; a new path, URL, repository or dependency with no reachability evidence is HIGH. The lane prompt points
Rust verification at `scripts/check-desktop.sh` (or an equivalent repository-provided optimized check script) when
the repository has one, and otherwise at the repository's documented cargo checks, without requiring a missing script
or relaxing verification.

A D3+ change on the flash/default path (`DIFFICULTY: D3|D4` in the brief or PR body, or an `## Invariants` section,
with no high category named) without per-invariant failing-first evidence — one test per invariant, the captured
failing output on the pre-fix code, and the test name with before/after output in the report — is HIGH. For the high
categories (`deep-high`, `ultrabrain`, `architect`) the check is the outcome only: the invariants are documented and
each is covered by a test, and a missed failing-first step is not a finding.

The missing-evidence rule counts a skipped or todo test, an empty test body, a test that only calls the code without
asserting and an assertion that cannot fail (a constant predicate, a try/catch that swallows, a test that only prints)
as **no evidence**: on the flash/default path a D3+ change that rests on such tests is HIGH, and on a high category an
invariant whose only coverage is such a test is uncovered and therefore HIGH, while a stub test that is not
load-bearing is a note. `prompts/review.md`, `prompts/review-lane.md` and `prompts/lane-footer.md` carry the same rule;
`docs/workflow.md` mirrors it.

Each finding names its severity (HIGH/MEDIUM/LOW), the named reason when one fits, `file:line`, the problem and the fix.
A `file:line` or a command the reviewer ran is a citation; an inferred reason is labelled `inference`, and where the
brief, commit message or PR does not say why, the report says `record is silent`. The report lists every command with
its exit code (`none run` when there are none) and what it could not verify under `Unverified`. A partial review is never
CLEAR: when an unverified area could hide a HIGH or MEDIUM finding, the verdict is BLOCK. HIGH and MEDIUM findings mean
`BLOCK`.

| Reason | Trigger |
| --- | --- |
| **Numeric claims** | A number with no method, limiter or run count. |
| **Blast radius** | No what-else-breaks or safety proof, or an unstated module, wire format, flag or consumer. |
| **Prose** | AI tells, or mixed documentation modes (tutorial, how-to, reference, explanation); MEDIUM, and a docs-only change blocks. |
| **Runtime evidence** | A mock, an older build or an inferred value instead of the running app or command at head. |
| **Repeat finding** | The same finding again with no automated check added; a third occurrence without one is a BLOCK. |

The collector reads only the answer's last non-empty line: a reviewer that quotes its prompt or repeats an earlier
verdict higher up is not read as answering with it, and a verdict with anything still under it is no answer at all.
Both prompts end in `VERDICT: <CLEAR|BLOCK>` — a placeholder, never a finished verdict line — so an echo of the
instructions cannot be mistaken for one. A verdict-less turn writes no receipt (unless a timeout after a spawn records
BLOCK with the diff unverified); a background PR review restarts such a turn once in a fresh process and records the job
as `failed` with `no verdict after 2 attempts` if it fails again. A reviewer that exits non-zero or is stopped at its
deadline is not restarted.

### The reviewer session (background PR option)

The foreground `dori review <owner/repo#N>` runs the reviewer in the caller's process. The non-default
`dori review <owner/repo#N> --background` opens a tab in the lead's workspace, starts a worker there, prints
`REVIEW_STARTED ...` and returns; `--background --restart` replaces only a start that never wrote its running row.
The worker's cwd is the store root and caller review settings are forwarded as absolute paths. A background review
never writes a lane receipt and never uses the lane prompt; PRs, including `lane/<key>` PRs, use `prompts/review.md`
with the server-rendered `gh pr diff`. `state/reviews/jobs/<job>.json` holds state, worker/reviewer identity, progress,
deadline and failure fields; `state/reviews/<job>.log` keeps full output; terminal rows/logs are pruned (20 kept, 7
days) while receipts stay. A second `--background` for the same PR while live prints `REVIEW_RUNNING ...`.

A background review is bounded by the review ceiling's wall clock (2 hours; `DORI_REVIEW_TIMEOUT_MS` overrides) and a
5-minute silence guard (a shorter `DORI_REVIEW_IDLE_MS` still wins): silence stops and restarts the reviewer once, and
a second silence or verdict-less turn fails the job with `silent`/`noverdict` and `previousError`. A start that never
writes its running row within 60 seconds fails and its tab closes. Admission is a memory question only: one reviewer
needs about 500 MB, and a start is refused while free memory is below the shared floor or the live review count reaches
`memFreeMb / 500`. A dead worker is checked against the sha recorded before the reviewer ran: if the receipt exists the
job is `done`; otherwise failing the job is reported once with the log. A recorded reviewer pid is stopped only when its
host and start time still prove its identity.

### Duty

`dori duty` drains background PR review records at the end of each pass: it reports `review-starting`/`review-running`
with the last output line, `review-slow` once past two hours, and `review-done`/`review-failed` when the receipt or
failure lands. Duty never spawns a reviewer, runs `omo -p`, fans out a session, splits a diff, writes a receipt, kills a
review for its age, or expires a review request. It drops an unreadable background record so it cannot wedge the loop.
`dori status` adds one `REVIEW ...` line per active background job.

## The lane merge gate

`dori merge <key>` checks the CLEAR lane receipt covering HEAD (exact tip or both ids matching), pushes `lane/<key>` to
the lane repo's own remote (fork when present, else origin; an upstream is refused), creates or updates the PR against
`main`, refuses while checks are pending/failed or a `pull_request` workflow run at the head is not green (a repository
with no workflows records `checks=none`), merges with a merge commit, and deletes the remote branch. There is no waiver
path: `dori merge <key> --waiver ...` is refused, and a no-checks repository with workflows keeps its refusal until
checks are green. `dori merge <owner/repo#N>` gates non-lane PRs on a CLEAR PR receipt at that head plus checks.

`dori done <key>` refuses a tip with no CLEAR receipt (naming `dori review <key>`) and closes after the receipt exists
or the lane committed nothing. `dori done --drop <key> --reason <text>` closes
without landing, removes the worktree and branch, and requires a clean worktree first. Legacy `reviewer_timeout`,
`reviewer_empty` and `review_partial` receipts remain failures, never passes. A lane started before the gate has no
recorded base and closes with an explicit `no review gate` note.

## `dori status`

Every open lane is listed, then the 30 most recently active closed ones (`done`/`dropped`) behind one summary line;
`dori status --all` prints every lane. Every lane's pane is placed from one pane listing per runtime, so the table
costs no subprocess per record; closed lanes are read from records and receipts alone. `STALE` and `MISMATCH` lines
flag a gone pane or a pane outside its worktree.

Each lane row ends with `review=reviewed`, `review=<verdict>` (for example `review=BLOCK`) or `review=no receipt`, from
the receipt pinned to the lane's current tip (or one whose patch identity matches the current `base..tip`). `reviewed`
means a CLEAR receipt covers the tip; any other verdict means that receipt refused it; `no receipt` means neither. A
closed lane's column is read from its recorded tip without a git call. An unreadable receipt makes the column
`unreadable`, never a crash.

## Limits and cleanup

Each lane commits in its own worktree on branch `lane/<key>`, so `base..tip` is only that lane's history and another
lane cannot add to it. `dori done` checks the tree is clean, closes the pane, verifies `main` contains the lane from
the PR merge (or fast-forwards it as a legacy local fallback), then removes the worktree and local branch. A moved
`main` without the lane refuses with `main moved: rebase required` and keeps both. `dori done --drop` removes them
without landing; a LOST lane keeps its tree until dropped. `dori worktrees list|prune` reports or removes orphan
worktrees and `lane/*` branches (never dirty, never `--force`). `dori sweep` closes idle or done panes of closed lanes
and finished review worktrees, never the lead, duty or a working agent, and `--reap-ghosts` also reaps hc ghost shells.
