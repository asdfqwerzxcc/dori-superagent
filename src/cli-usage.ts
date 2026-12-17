export const USAGE = `dori - a proactive multi-session harness on herdr or hc + omo

  dori up [--cwd DIR] [--retire-old true]     open lead, duty and loops; a live lead is kept, --retire-old swaps it
  dori role <lead|duty> [REF|-]               register a session (w1:p3, herdr:w1:p3, hc:t7) as lead or duty (default: this one); - drops a stale role
  dori start <key> --brief FILE [--cwd DIR] [--model M] [--category C] [--on MACHINE]
                                              open a lane: new tab, omo session, brief + lane rules; the model's family
                                              adds its tuned prompt file unless the category is a high tier; --on MACHINE
                                              opens the lane's terminal on that hc machine instead (address MACHINE/tN,
                                              --cwd is a path there, no hub worktree; records, sends and done stay here)
  dori report <key> --text T [--status working|waiting]
  dori ready <key> --text T --evidence LINK [--evidence LINK ...]
  dori send <lead|duty|key|pane> --text T     deliver now, or queue until the pane's agent is idle
                  [--to-shell]                operator only: type this one message into a pane with no agent
  dori inbox list <pane|role|key>             queued entries: index, state (queued|typed|held), sender, time, first 60 chars
  dori inbox ack <pane|role|key> <index>      drop a held entry: it did reach the pane
  dori inbox resend <pane|role|key> <index>   release a held entry: the next flush delivers it
  dori inbox drop <pane|role|key> <index>     throw away a queued entry: it never reached the pane and never will
                  [--all]                     throw away every queued entry of the inbox; held and typed entries stay
  dori duty [--once] [--interval SECONDS]     flush inboxes, nudge idle lanes, escalate, detect lost lanes
  dori duty stop [--text WHY] | resume | status   kill switch
  dori loop [--once] [--interval S] [--max-lanes N] [--max-starts N] [--max-load L] [--force]
                                              hourly: sync backlog, audit missed work, start the next item, ask decisions
  dori loop stop [--text WHY] | resume | status   kill switch and last run
  dori backlog add <id> --brief FILE [--title T] [--priority 1-9] [--cwd DIR] [--repo DIR] [--decision Q]
                                              --repo DIR = checkout the lane starts in; a brief may carry repo: <path>
  dori backlog list | decide <id> --text ANSWER | drop <id> [--text WHY]
  dori backlog import <owner/repo> [--label dori] [--cwd DIR]   open labelled issues -> items
  dori board post --thread <id|new> [--channel C] --text T [--label L]...
  dori board reply <thread> --text T
  dori board read <thread> [--json]
  dori board tasks [--state waiting|ready|claimed|blocked|done] [--json]
  dori board task create --title T [--needs ID]... [--data K=V]...
  dori board task claim [<id>|--ready] [--lease 300] [--for W]
  dori board task renew|release|complete|fail|block <id> --token T ...
  dori board task unblock|cancel|reopen <id> ...
  dori board task needs <id> --add|--remove ID...
  dori board compact [--json]                 fold the event log into one snapshot
                                              every board command takes --json
  dori sop list | show <id> | validate <id>   SOP definitions under <home>/sops/<id>.json
  dori sop new <id> --title T [--from bundle|<id>]
                                              default template: agent -> approval -> script (the gate names bundle <id>)
  dori sop run <id> --bundle B                create a run with every node waiting
  dori sop step <run> <node> --state S [--note T]
                                              S = waiting|running|blocked|done|failed|skipped
  dori sop gate list [--json]                 runs waiting for a human decision
  dori sop gate show <run> <node>             read-only: sop, node, state and the bundle it names
  dori sop gate approve <run> --by NAME [--note T]
  dori sop gate reject|skip <run> --by NAME --reason T
                                              approval = the one human gate: at most one per SOP, and it names its bundle
  dori sop rerun <run> <node>                 reset that node and everything after it
  dori labels [--repo owner/name] [--apply]   one status: label per issue/PR; fixes 0 or 2+; dry-run unless --apply
  dori stale [--repo owner/name] [--days-pr 14] [--days-comment 7] [--apply]
                                              stale PRs get a nudge then a close; stale issues get needs-info (never closed)
                                              no --repo = this checkout's github origin; writes need config/repos.json allow
  dori review <owner/repo#N> [--model M]      fresh omo reviewer at the exact head -> receipt; no time cap
  dori review <owner/repo#N> --background [--restart]
                                              open the reviewer in its own session and return; --restart replaces a
                                              start that never wrote its running row; a start that never does fails
                                              after 60s; memory, never a clock, limits the count
  dori review --job <id>                      the background reviewer's worker (started in its own session)
  dori review --list                          active and recent jobs; finished rows/logs are pruned (20 kept, 7 days)
  dori review --sweep-sandboxes                report recorded orphans and unrecorded leftover sandboxes; --apply
                                              removes them, without it nothing is deleted
  dori review <owner/repo#N> --attest --verdict CLEAR|BLOCK --reviewer R --evidence E
                                             record a review done elsewhere as the PR receipt (no child process)
  dori review <lane-key> --attest --verdict CLEAR|BLOCK --reviewer R --evidence E [--summary S]
                                             record the lead reviewer's verdict as the lane receipt; needs a saved
                                             review diff whose patch-id matches the current base..tip
  dori review --lane <key> [--model M] [--restart] [--legacy-kill]
                                              record the request and print QUEUED <key> <tip> <job>; duty never
                                              spawns a reviewer; a request has no deadline and is never expired.
                                              --restart replaces the request; --legacy-kill also kills a reviewer
                                              tree an older dori recorded
  dori merge <lane-key|lane/key> [--dry-run] [--waiver TEXT]
                                              default gate: CLEAR lane receipt at the head -> push lane/<key> to the
                                              lane repo's own remote (fork when present, else origin) -> PR against
                                              main -> checks green (or none) -> merge commit -> delete the remote branch
                                              --waiver TEXT lands a lane whose ONLY refusal is the check gate's
                                              no-checks answer (Actions disabled, no check registered): the text is
                                              recorded verbatim on the lane receipt and dori status shows review=waived;
                                              a waiver never covers a failing check or a missing/BLOCK receipt
  dori merge <owner/repo#N> [--dry-run]       PR form: CLEAR receipt at that head + green checks and pull_request
                                              workflow runs when configured -> squash merge (refused while workflow
                                              status cannot be verified)
  dori done <key> [--rebase]                  lead closes a READY lane; needs a CLEAR lane receipt unless it committed nothing
                                              --rebase moves the lane onto current main first and re-records its base; the
                                              receipt still covers the new tip when the patch-id matches, else review again
  dori done --drop <key> --reason TEXT        remove a lane's worktree and branch without landing it on main
  dori recover <key> [--brief FILE] [--as NEWKEY] [--model M] [--category C] [--cwd DIR] [--group G]
                                              wedge recovery: commit dirty work as a wip checkpoint, preserve the checkpoint
                                              ref, close the session, drop the lane with the reason, verify the checkpoint,
                                              and start a replacement (fresh <key>-N by default) whose brief merges it
                                              and does only what remains
  dori worktrees list                        every lane worktree with its status and orphan reason
  dori worktrees prune                       remove orphan worktrees and their lane/* branches (never dirty, never --force)
  dori cleanup [--dry-run|--apply] [--days N] [--reports-days N]
                                              remove scratch entries older than N days (default 3) from tmp, .scratch
                                              and ~/.cache/dori-scratch, and report entries older than 30 days or
                                              one file over 1GB (never the last 7 days); open lanes' items stay;
                                              dry-run unless --apply; duty applies once a day and records the list
                                              in state/cleanup/<date>.json
  dori sweep [--dry-run] [--reap-ghosts]     close idle or done panes of closed lanes and finished review worktrees;
                                              never the lead, duty or a working agent, and never a queued review's pane;
                                              --reap-ghosts also ends hc's ghost shells (a finished terminal's live
                                              shell, or a shell under a core with no terminal record); only listed
                                              without it, and never one that holds work or a live pane
  dori migrate [--to hc|herdr] (--lane K | --role lead|duty|duty-loop|hourly-loop | --all) [--dry-run]
               [--wait-minutes N] [--resume]  hand sessions over to another runtime; MIGRATED, SKIP, DEFERRED,
                                              or MIGRATE_ROLLBACK (exit 3) per session
  dori build pass <version> --commit SHA --platform mac|linux|windows --machine M --sha256 HEX
                  --passed install,service,new-dori,first-answer --service-path PATH --evidence FILE
                                              QA lane: record a real-machine pass of this exact build
  dori build handoff <version> --commit SHA --platform P --url URL --to MACHINE --sha256 HEX [--name F]
                                              hand a build to the owner: download privately into
                                              MACHINE's Downloads and check sha256; refused without a complete
                                              pass for the same version, commit, platform and artifact sha256
  dori restart                                restart the supervisor tree; waits for a fresh heartbeat and all five units
  dori lead-restart [--dry-run] [--force] [--session FILE] [--drain-timeout SECONDS]
                                              find the lead by the pane's process tree, kill it, and relaunch the same session
                                              once the pane is a shell; --dry-run prints PID, session and engine only
                                              from inside the lead on Windows, exit 0 means handed to an out-of-tree worker
                                              internal worker flags: --swap-worker, --pane REF, --prompt FILE, --drain-ms N,
                                              --marker FILE, --go FILE, --go-timeout-ms N, --parent-pid N, --busy-token TOKEN
                                              (not for operators)
  dori plugin list | enable <name> | disable <name>
                                              the registry and state/plugins.json; the supervisor re-reads it every 5 s
  dori remote add <name> --ssh <user@host> [--repo PATH] [--os linux|windows]
  dori remote list
  dori remote start <name> <key> --brief FILE [--dry-run]
                                              run a lane on another LAN machine over ssh; --dry-run prints scp+ssh
  dori agent [--port 7799] [--host 0.0.0.0]   serve /pair and /status over pinned TLS to the LAN only
  dori link [--port 7799]                     print a 10-minute pairing code, the agent fingerprint and the LAN address
  dori link <host:port> [--fingerprint FP] [--code CODE] [--name NAME] [--replace]
                                              pair this machine: the fingerprint is compared by a person, then the code
  dori devices                                poll every linked device's /status: CPU, RAM, sessions, last answer
  dori devices remove <name>                  forget a linked device
  dori exec <device> [--cwd DIR] -- <command> [args...]
                                              run a whitelisted command on a paired device over sealed /exec
  dori usage [--json] [--provider X] [--since 24h|7d|today|all] [--url URL]
                                              read GET /api/report from the console server; a down server is
                                              an error, never a silent snapshot fallback
  dori doctor [--json] [--online]             PASS/WARN/FAIL for this machine; --online also checks gh/glab auth
  dori status [--all]                        runtime, roles, supervisors, plugins, every open lane and the most
                                              recent closed ones; --all prints the whole lane history
  dori tests [--diff <range>] [--json]        the test files a diff reaches: name convention, imports, one reverse
                                              hop; prints the ready-to-run bun test line (default origin/main...HEAD)
  dori test-tmp prune [--older-than 1d] [--dry-run]
                                              one root for every temp dir a test or fixture makes (<home>/state/test-tmp,
                                              DORI_TEST_TMP overrides) plus older runs' leftovers in the OS temp dir;
                                              --dir DIR sweeps a scratch instead of the real one

--text may be omitted to read the message from stdin.
send, report and ready exit 3 and print HELD <target> when the delivery may or may not have reached the pane:
it is held and never resent, so do not send it again: check the pane, then dori inbox ack or dori inbox resend it.
QUEUED (exit 0) means it waits in the pane's inbox.`;
