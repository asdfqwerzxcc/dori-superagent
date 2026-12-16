# Supervision: what runs with Dori, and how it comes back

Dori's always-on half runs outside the sessions, so a closed tab or a dead workspace cannot silence it.

One supervisor owns every long-lived child. The children stay separate processes on purpose: duty is the delivery path
and must not be killable by an exception in update-check or the hourly loop. The watchdog stays separate because it
exists to resurrect the supervisor and cannot resurrect itself. The timed side-jobs (`ensure-up`, `update-check`,
`discord-supervision`) are plugins and run as their own supervisor children; see [plugins.md](plugins.md).

| Process | Parent | Writes | Log |
| --- | --- | --- | --- |
| `supervisor.ts` | launched by `dori up`, `dori restart`, or the watchdog | `state/supervisor-heartbeat`, `state/supervisor.json`, `state/gateway-heartbeat` (compatibility) | `state/supervisor.log` |
| `discord-gateway.ts` | supervisor | `state/gateway-ws-heartbeat` (each Discord heartbeat ack) | pane output, else `state/gateway.log` |
| `duty`, `loop` | supervisor | their own files under `state/`, `duty/`, `loop/` | pane output, else `state/loops.log` |
| `plugins/run.ts <name>` | supervisor (one per enabled plugin) | `state/plugins/<name>.json`/`.tick`/`.lock` (the compatibility mirror), `.lock.d/owner.json`, `.contenders/`, plus its own `state/` files | pane output, else `state/loops.log` |
| `gateway-watchdog.ts` | launcher | `state/gateway-watchdog-heartbeat`, `state/watchdog-supervisor.json` | `state/gateway-watchdog.log` |

The watchdog treats a stale supervisor heartbeat as a whole-stack failure, but a stale Discord socket alone costs only
the gateway child: the supervisor restarts that unit in place, so a socket reconnect does not churn the stack.

## Unit panes

When the chosen runtime answers (`herdr`, or `hc` when it is the selected kind), each supervisor child runs as a plain
command in its own pane instead of a headless pipe, so `herdr pane list` shows the always-on half:

- **Where**: one workspace labelled `dori-ops` on herdr, or one `dori.group=dori-ops` label group on hc. Every unit gets
  its own tab/pane; herdr's workspace root shell becomes the first unit's pane, later units use `tab create --no-focus`.
- **Title**: the pane label is the unit name (`discord-gateway`, `duty`, `loop`, and every enabled plugin).
- **Log**: `herdr pane read <pane> --lines 200` (or `hc read <terminal>`) is the unit's log in this mode; headless
  children keep writing `state/gateway.log` / `state/loops.log`.
- **No duplicates**: before opening a pane, the supervisor looks for every pane with the unit's title in the ops
  workspace and adopts the one whose own shell subtree holds the unit process, matched by pid and command: herdr reports
  a foreground command line whose interpreter is the unit's own program and whose argv is exactly the unit's script and
  args, and the pane's `shell_pid` plus the parent links confirm its `bun` child; hc reports the terminal's foreground
  command line against the same interpreter. Any foreground entry that cannot be identified as the pane's own shell is
  doubt, even when a bun child exists and even when herdr reports no pid for it; when herdr reports no readable command
  line for the entry in front, the shell's sole bun child is accepted (a path form herdr reports differently must not
  leave the unit unplaced forever). hc has no process tree, so a foreground it cannot name is doubt: if this supervisor
  typed into that pane, its pid is the unit; otherwise the pane is closed after a bounded wait (10 s when it is the only
  candidate, `_pane_doubt_closed`) and replaced, so a foreign bun cannot suppress the unit and an unnameable unit still
  starts. When a named or hinted pane already is the unit, an unnamed hc leftover is closed at once (duplicate cleanup,
  no wait) and a herdr leftover is only logged (`_pane_doubt_left`).
  A dead unit restarts in that same pane; a pane that refuses the command is closed (retried) and only a confirmed close
  is replaced. A process list that cannot be read waits and retries placement, and a typed pane that will not close
  waits too (`_pane_close_held`), because its pending line could still run. A fallback clears only the recorded pane,
  not the unit, so a headless child that fails to start still leaves a dead record instead of no record.
- **Start retry**: a command line typed into a shell can be swallowed while the shell is still starting or still
  finishing its previous job. The first typed line gets 10 s (the old wait's budget, kept for a slow bun start under
  antivirus or load; a unit seen by the read just before the close is adopted), then its pane is **closed with that
  pending input** and the next line goes into a fresh pane after a 1 s, then 2 s backoff (the 4 s cap applies only when
  more attempts are configured; three attempts at most). A line is never typed twice into one shell, so a pending first
  line can never run later as an untracked copy, and a pane that will not close is waited on instead of replaced by a
  headless copy. The typed panes are persisted in `state/panes-pending.json`, so a `dori restart` in the middle of a
  start window closes that pane instead of typing over the pending line. The file is replaced atomically (temp file
  plus rename) and a failed write is logged; if it cannot be read, every stopped pane is treated as possibly holding a
  pending line and is closed before reuse, so an unreadable file costs a reopen but never a duplicate line. While the
  file is unreadable the supervisor does not write a new set at all (a filtered set would drop panes it never scanned);
  it stays in close-before-reuse mode until a restart reads a readable file. A failed write replaces the file with
  `{}` (valid JSON, read as unreadable), and if even that fails it leaves `panes-pending.json.degraded`, which also
  reads as unreadable, so a restart still fails safe; only when the marker cannot be written either does the stale set
  remain. A missing state directory is unknown rather than a trusted empty set. An adopted unnamed hc pane stays in the
  set, so a restarted supervisor adopts the same live unit again instead of closing and recreating it after 10 s. The 30 s budget covers the reuse of an existing pane, every `open`, and every line after the first; a pane
  opened past the deadline is closed without a line being typed. All units share one `dori-ops` workspace even when
  they start at once.
- **Fallback**: a missing runtime, no runtime on PATH, or a runtime that does not answer at startup logs one
  `SUPERVISED panes_unavailable ... headless=1` line and keeps the headless children. A pane that fails later (after its
  close was confirmed) logs `SUPERVISED <unit>_pane_fallback ...` and falls back; an unreadable process tree logs
  `_pane_unknown` once and keeps retrying placement instead of starting a second copy. `dori restart` and `dori up` then
  print `UNITS panes=<live placed>/<expected> headless=<units|none> dead=<units|none> missing=<units|none>`: `panes`
  counts a unit recorded in a pane whose unit pid is alive (the runtime pane itself is not re-queried), `dead` counts any
  recorded unit whose pid died (with or without a pane), and `headless` counts a recorded unit without a pane whose pid
  is alive. In `up`, a supervisor that started less than 30 s ago is labelled `UNITS snapshot=startup` (its units may
  still be registering), and a dead supervisor record or a headless home prints no `UNITS` line; `status` prints it
  whenever a supervisor record exists (with `fallback=` / `panes_unavailable=` notes); `restart` always prints
  it, with `units=headless` naming every unit headless. Unit, pane and log names are stripped of terminal control
  characters before they reach any line, including the `_pane_*` log lines and the restart's missing parts. The core
  names come from one list shared by the supervisor and the restart/up expectations.
- **Restart**: killing a unit process is noticed within a second and the unit is started again in its pane after the
  usual 5 s delay; `dori restart` kills and restarts the supervisor, and the panes are reused, not duplicated.

**Headless option**: `supervisors.panes: false` in `$DORI_HOME/config.json` turns the pane layer off. No `dori-ops`
workspace or unit pane is created; the same core and plugin children run as the headless processes they already fall
back to, with their output in `state/gateway.log` and `state/loops.log`. `dori status` and `state/supervisor.json` read
the same in either mode (the units simply carry no `@pane`), and `dori up` / `dori restart` print the mode as
`units=headless` instead of `units=panes`. The default, `true`, keeps pane mode; a supervisor that cannot reach the
runtime still logs one `panes_unavailable ... headless=1` line and keeps the headless children.

The pane command line is quoted for the pane's shell (PowerShell on Windows herdr, `sh` for hc). On herdr the unit is
the direct `bun` child of the pane's shell in the OS process tree, so `process-info`'s shell pid plus the parent links
identify it; when herdr reports a foreground command line, the unit's script and args are matched there first, and no
command-line scan is ever spawned. hc reads its terminal's foreground process and command line. The supervisor records
`name:pid@pane`; `dori status` prints it, and `dori restart` / `dori up` add the `UNITS` line naming any headless unit.

The supervisor never asks PowerShell for process status. A recorded pid is checked with `kernel32!OpenProcess` on
Windows, or `kill(pid, 0)` on POSIX, and the process tree is a Toolhelp32 snapshot on Windows (one hidden `ps` on POSIX).
One `Get-CimInstance` remains on an explicit lead restart, hidden, because the lead stack is identified by command lines
the kernel does not expose; the gateway guard runs the other, hidden, only when a supervisor record cannot prove a live
supervisor. A supervisor status read or a restart never spawns it.

Measured cost on this host (Windows 11, herdr 0.9.5, 2026-11-23, 8 empty unit panes): each PowerShell pane host is
~55 MB private / ~72 MB working set, and the herdr server grows ~2.6 MB private (terminal state) per pane. At 8 units
that is ~460 MB private / ~585 MB working set, far above the +10 MB/pane Linux budget; on a POSIX host with `sh` the
per-pane cost is a few MB plus the same terminal state. The unit process itself costs the same either way; pane mode adds
the shell.

The repo owns each program under `src/supervisors/`; `~/.dori/bin/*.ts` is a two-line shim into the installed checkout, so a
launcher or the watchdog keeps spawning the same path it always did.

## Loop budget

The hourly loop's caps come from `$DORI_HOME/config.json`: `maxLanes` (default 5) and `maxStarts` (default 2). When
either key is present the supervisor starts the loop unit with `--max-lanes <n> --max-starts <m>` (the missing key is
filled from the default); when neither is present the unit is started as plain `loop`, so its own defaults apply.
`dori up` passes the same flags to the hourly pane when the loops are not supervised. The loop's host guard is unchanged:
nothing starts while free memory is under 10% or the 1-minute load is above the core count, whatever the caps say.

## `dori status`

```
RUNTIME herdr (from config)
lead=w9:p1 duty=w9:p4 duty-loop=supervised(pid=18000) home=C:\Users\USER\.dori
STALE <role>=<ref>: pane not found          # only when roles.json names a dead shell or a gone pane
SUPERVISED supervisor up pid=12836 hb=1s units=discord-gateway:4528@w9:p3,duty:18000@w9:p4,loop:19416@w9:p5,ensure-up:8368@w9:p6
WATCHDOG up pid=5204 hb=0s
PLUGIN ensure-up up pid=8368 hb=2s
PLUGIN update-check up pid=3140 hb=3s (next 04:00)
PLUGIN discord-supervision up pid=9977 hb=4s
```

`duty=` is the recorded duty **agent** session (an omo session with `prompts/duty.md`), so a stale agent is cleared and
printed as `duty=-`. The supervisor's `cli.ts duty` loop is a different process; when it is alive the same line carries
`duty-loop=supervised(pid=18000)`, the pid the `SUPERVISED` line's `duty:` unit carries. A pane-mode home prints the
recorded ref (`duty=w9:p4`) and no `duty-loop=`. A lead or duty-agent role whose pane is a bare shell (with liveness not alive/doubt) or an exited TUI is printed as
`STALE` and cleared (lead: rebound first when the session pointer names a live candidate), never accepted by the next
send; `duty-loop`/`hourly-loop` are printed only. `prompts/duty.md` still describes keeping a `dori duty --interval 60` pane; in supervisor mode the kickoff user message explicitly overrides it and forbids a second `cli.ts duty`. The supervisor is `up` only when its recorded pid is alive **and** its heartbeat is inside the 90 s window; the liveness
read is kernel32 `OpenProcess` on Windows, so a status command never opens a console window. The watchdog
line is separate: its own heartbeat and record, one stale threshold, one grace window. Plugin lines come from
`state/plugins/<name>.json` plus the child's own `.tick` beat; a disabled plugin leaves no line, and
`PLUGIN ensure-up ... (off)` means `state/ensure-up.off` is present. A role whose pane is gone is printed as `STALE`, and
`dori send <role>` refuses it instead of queueing text nowhere.

## `dori restart`

Kills the supervisor and every child its records name (`state/supervisor.json` units, `state/plugins/<name>.json` and
`state/ensure-up.json`), so a supervisor killed on its own does not leave orphans behind. A recorded pid is taken only
when it is alive and its OS start time matches the record, so a pid Windows reused for another process is left alone.
It starts one supervisor again and returns only when the supervisor
heartbeat, `gateway-ws-heartbeat` (the Discord socket actually acked) and the units — the three core children plus every
enabled plugin — are newer than the moment the restart began. `RESTART INCOMPLETE` (exit 1) means one of them did not
come back, and the lines above the verdict say which. An attempt that comes back short is retried once with the same
ensure step; when it fails again, each missing piece is printed as `RESTART MISSING <heartbeat|gateway-ws|unit|ensure-up>`
and the verdict carries `retried=1`.
A live watchdog is left alone; a missing one is started.

Measured on this host (Windows, herdr 0.9.5, 2026-11-16). These runs predate the plugin split: "five units" means the
three core children plus the two side-jobs that were units then; the plugin children are restart-checked the same way.

- Swap from the pre-merge pair: `RESTARTED killed=7 ms=5818 ws=2s` (the two old supervisors and their five children).
  `GATEWAY_READY` landed at 10:51:00, one second after the new supervisor started.
- Killing only the supervisor and running `dori restart`: `RESTARTED killed=0 ms=3853 ws=0s`; all five units came
  back with new pids. Bun on Windows exits the children with the supervisor, so the command-line cleanup found nothing
  left to kill; the new supervisor rebuilt them.
- The ensure-up loop came back with the supervisor, no separate step.
- The watchdog recovered a killed supervisor unaided in 80 s: `WATCHDOG_STALE supervisor=94s ws=82s`, then
  `WATCHDOG_SPAWN supervisor pid=3716`; the five units returned with new pids.

## Why the keep-alive layers stay separate

Three layers keep the always-on half alive, and they stay three on purpose because each covers a different failure
domain:

- **`DoriGatewayGuard` (scheduled task)** is the boot anchor. It is the only layer that runs when nothing else does: no
  supervisor has started yet, or the whole tree died and the watchdog with it. Folding it into the supervisor would leave
  nothing to start the thing that starts the supervisor.
- **The watchdog** runs outside the supervised tree and restarts the supervisor (20 s checks, a 90 s stale window). It
  exists to kill and replace the supervisor, so it cannot live inside the tree it kills; it cannot resurrect itself,
  which is why the boot anchor sits above it.
- **`ensure-up`** runs inside the tree and revives the lead with `dori up` (20 s checks). Its subject is the lead pane,
  not the supervisor heartbeat: a live supervisor with a dead lead is healthy to the two layers above and broken to
  the user.

Merging them would make a guard die with the thing it guards. The composition is deliberately nested: scheduler ->
watchdog -> supervisor -> ensure-up, each watching the layer below and none watching itself.

## Host guard

The `DoriGatewayGuard` scheduled task runs `bin/ensure-gateway.ps1` every minute and is the cover for "the watchdog
itself dies". The repo owns both halves: `bin/ensure-gateway.ps1` is the launcher (deployed to `~/.dori/bin/`), and
`src/supervisors/ensure-gateway.ts` is the program it runs from the installed checkout (`~/.dori/bin/ensure-gateway.ts`
is the manual shim).

**Follow-up flag (not implemented).** The guard's stale-supervisor path duplicates the watchdog's supervisor check:
the watchdog takes the tree down when the supervisor heartbeat is older than 90 s and re-checks every 20 s, while the
guard does the same with a 120 s window every minute. While the watchdog is alive it normally acts first, so the guard's
runtime restart is a fallback for "the watchdog is dead"; its unique value is the boot anchor. A later lane could
narrow the task to boot-only — start the stack when no live supervisor record/heartbeat exists, and leave stale
supervisors at runtime to the watchdog. This lane records the duplication only; guard behaviour is unchanged.

A fresh `supervisor-heartbeat` under a live `state/supervisor.json` record is healthy: the guard prints one
`GUARD HEALTHY` line and reads no process list. A stale or missing heartbeat, or a record that cannot prove its
supervisor, takes the whole tree down:

- The kill plan is every supervisor process whose command line is the home shim or this checkout's
  `src/supervisors/supervisor.ts`, the OS subtree below each of them (headless children), and every pid
  `state/supervisor.json`, `state/plugins/<name>.json` and `state/ensure-up.json` name. A unit in pane mode is a child of
  its pane shell, not of the supervisor, so the records are the other half of the tree. Children are killed before
  parents; nothing descends from a recorded unit, because what a unit spawns is a session, not a unit. The guard's own
  process chain is protected.
- `GUARD KILL ... tree=<pids>` is printed and appended to `state/ensure-gateway.log` before the first kill.
  `GUARD SURVIVORS pids=<pids|none> killed=<n>` follows the last one. A survivor prints `GUARD START skipped=1` and
  exits 1 without starting a supervisor, because a new supervisor over a live unit duplicates it; the next minute
  retries. Otherwise the guard starts `bin/supervisor.ts`, waits for a fresh beat, and prints `GUARD RESTART` and
  `GUARD BEAT`.
- The reason is the incident of 2026-11-24: a parent-only kill left the unit children running and a second supervisor
  added a second ensure-up (`22836`/`8904`).

The merged supervisor keeps `state/gateway-heartbeat` fresh in the same 30 s beat as `state/supervisor-heartbeat`, so a
"missing gateway" read stays compatible. `state/gateway-heartbeat` remains a compatibility write for pre-merge
launchers and monitors.

Verified on this host (2026-11-25):

- A live healthy stack cost one record read and one liveness probe: `GUARD HEALTHY supervisor=18764 fresh=1`, killed
  nothing. `test/ensure-gateway.test.ts` covers the same path with a scan and a kill that must not run.
- A synthetic stale home (one fake supervisor, one fake unit, no unit record, heartbeat 10 min old) run through
  `bin/ensure-gateway.ps1`: exit 0, then
  `GUARD KILL fresh=0 supervisors=18056 tree=19284,4480,24648,18056`, `GUARD SURVIVORS pids=none killed=4`,
  `GUARD RESTART supervisor=24156 killed=4`, `GUARD BEAT supervisor=24156 fresh=1`. Both fake pids were dead and no
  `bun` process naming that home remained. The two extra pids are the `conhost.exe` children Windows gives the fake
  supervisor and its unit; a headless supervisor's own console hosts are part of its subtree the same way.

## ensure-up

`ensure-up` is a plugin (`src/plugins/ensure-up.ts`) over the same engine in `src/supervisors/ensure-up.ts`. The
supervisor starts its child while `state/plugins.json` enables it; the plugin idles and reports `off` while
`state/ensure-up.off` exists. Every 20 s the loop probes the pane `roles.json` registers as `lead`; only when that role
is missing or its pane is `gone` does it run `dori up`. A probe that fails is doubt and raises nothing. One plugin child
per home is guarded by the lock directory `state/plugins/ensure-up.lock.d/`, and that directory is the only admission
gate: the owner writes `owner.json` there and mirrors the same record into the historical
`state/plugins/ensure-up.lock` file, so an older release's child reads a live pid and waits instead of meeting a
directory. The older pid-only loop record `state/ensure-up.lock` is written as a mirror too but never read to admit a
loop, so a dead holder's pid reused by a live process cannot block the beat. A dead holder, a 2 s start-time mismatch, or a null or corrupt start older than
30 s is stale and is taken over through a per-generation `O_EXCL` token; a live old-format holder and a fresh null
start are doubt and stay held. A pane-mode `dori up` (loops not supervised) starts the same plugin child itself, but
only when the home has no supervisor process — the `startMissing` flag is not the gate. A supervisor whose beat is late
still owns the plugin, because a late beat is doubt about its health, not permission for a second loop.

`dori up` and `dori restart` reduce any ensure-up duplicates they find to one and print
`ENSURE_UP dedupe kept=<pid> killed=<pids> [failed=<pids>] [unverified=<pids>]`. The process holding the lock is never
ended in favour of an idle child; the supervisor's unit is the keeper otherwise, and among non-unit loops the freshest
beat wins. Its standby is left alone while another process holds the lock. The lock is re-read before every kill; after
the final keeper is resolved every other live candidate, the displaced initial keeper included, is ended. A kill needs
a positive start-time match: an unreadable or null start time is doubt and the pid is listed `unverified=` instead.
Every supervisor unit records its pid's OS start time, so the unit wait, the dedupe and the tree kill use the same 2 s
identity; the 10 s tolerance remains only in the supervisor record's own ownership check. A pid is
counted as `killed` only after a grace poll confirms the OS no longer holds it; otherwise it stays `failed=` with its
contender marker. A disabled plugin leaves no ensure-up process; an old null-start holder that cannot be killed safely
is listed `unverified=`. `ensure-up.off` keeps one idle loop. The cleanup runs again after a started supervisor registers
a live, start-time-matched unit. A live `run.ts ensure-up` process that no record names is found by a command-line scan requiring exactly
`[bun, <entry>, ensure-up]`: `Win32_Process` on Windows, `ps -ww` plus `DORI_HOME` on POSIX. A candidate belongs to
this home only on positive evidence: on POSIX its `DORI_HOME` value must be the same canonical real path (exact, never
a substring), and on Windows its entry path must be inside this home on a separator boundary, because Win32_Process
exposes no environment. A shared checkout outside the home is not attributable on Windows and is left alone rather than
killed, so another home's loop can never be ended. A process that only
mentions the entry in another argument is never a candidate; a pre-upgrade idle duplicate is a candidate and is killed
only with the same positive start match. If the cleanup killed the old
holder, the kept process is the ensure-up evidence until the loop record's next 20 s beat, so `dori up`/`dori restart`
do not report DOWN for that one tick. The line prints `kept=none` when nothing is kept. A plugin child that cannot take
the plugin lock writes `{ pid, at }` (its OS start time) under `state/plugins/<name>.contenders/`, refreshes that file
every 5 s, and retries the lock; it leaves the shared tick to the holder. Only a disabled plugin makes it leave; an
`ensure-up.off` loop stays waiting (the standby that takes over when the holder goes). The supervisor starts a plugin
child once while the plugin is enabled and starts it again only after that child exits; it does not use the tick to
restart a live child, so a waiting standby with no tick is not restart-looped. The library logger is silent; the CLI
prints the one dedupe line. The lock and contender rules apply to every plugin child, not only ensure-up; a corrupt
historical file is replaced, and an old-format holder whose own tick is stale — or missing while its claim is older
than three beats — is stale.

Because the decision is the lead's own pane, a `dori up` that finds a live lead opens no second workspace: it ensures
the supervised units and prints one line, and only `dori up --retire-old true` opens a fresh lead and closes the old one.
"Ensures" covers the whole pair: `dori up` asks `ensureSupervisors` when any recorded supervisor, the watchdog included,
is missing or dead, while a live record is skipped and a call that spawns nothing waits on nothing.

## Roles under supervision

The duty and hourly loops are supervisor children; on a runtime they are shown in the `dori-ops` panes described above,
which is why a `dori up` that opens panes under a live supervisor opens only the lead and duty panes and drops
`duty-loop` / `hourly-loop` from `roles.json`; a stale role left by an older layout is removed with `dori role <role> -` (clearing accepts the loop
roles; registering still accepts only lead and duty).

## What the merge removed

`gateway-supervisor.ts` and `loops-supervisor.ts` no longer exist. `state/loops-heartbeat`, `state/gateway-supervisor.json`
and `state/loops-supervisor.json` are neither read nor written; `state/gateway-heartbeat` stays as the compatibility
write for the Windows boot guard, and `gateway.log` / `loops.log` remain the child-output logs of headless units (pane
units log to their pane). `dori restart` reads records now, not command lines, so a host still running the pre-merge
pair must have those old processes stopped once by hand (or by the boot guard) before the merged supervisor takes the slot.

The plugin merge removed the `gateway-catchup` and `silence-check` plugin names: `discord-supervision` is one child with
one record, one `.tick` beat and one lock, and it starts the sweep and the ladder together, each under a 30 s deadline, in
one 60 s tick. Both duties keep
their own state (`state/gateway-last.json` with the gateway, `state/silence-check.json` alone) and their own log prefixes
(`GATEWAY_CATCHUP`, `SILENCE_CHECK`). A `state/plugins.json` that still disables either old name keeps the merged unit
off until `dori plugin enable discord-supervision` clears it; see [plugins.md](plugins.md). Run `dori restart` once after
upgrading: `dori restart` kills the old tree first and then stops start-time-matched old plugin processes and removes
their files; `dori up` skips the cleanup while a live pre-merge supervisor is present and prints
`LEGACY_PLUGIN skipped=1 live_pre_merge_supervisor=1 next=dori restart`.

## Tests on Windows

`bun test ./test/` is green here except for guards that name win32 and why:

- `install.test.ts`: `install.sh` is a POSIX shell installer run through bash; the POSIX CI jobs cover it.
- `shq.test.ts`: the subject is the single-quote form a POSIX `sh` reads; Windows has no `sh`.
- `runtime-select.test.ts` ("non-executable file named hc"): Windows has no executable bit, so `accessSync(X_OK)` passes
  for any file on PATH.
- `e2e.test.ts`: the fake agent is a POSIX shell fixture that a Windows herdr pane cannot execute; the Linux/macOS CI
  jobs run the real-herdr end-to-end.
- `gate.test.ts` checks the private 0600 diagnostic only on POSIX; `statSync` synthesizes 0o666 on Windows.
