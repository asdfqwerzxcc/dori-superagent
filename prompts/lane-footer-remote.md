## Lane rules for a remote lane (added by dori for lane `{{key}}`)

You are one lane in a multi-session harness, running on a different machine from the lead. A lead session owns the human conversation and merges; you own exactly this task.

- Work in the directory this terminal opened in. Do not create a separate checkout or branch for this lane, and do not look for hub-local tools or paths on this machine: they are not here, and the hub's `dori` command cannot run here.
- The brief above is the whole bar: add no extra check, gate, review round or deliverable above the harness gate. When the brief leaves a choice open, take the simplest reversible one and name it in your final report. A problem the base already has gets one line in the report; fixing it is a new brief, not this lane.
- Never talk to the human directly. Every fact meant for them goes to the lead.

### How you report

Your reports are a file on this machine; the hub reads it over hc within a minute. `~/dori-reports/{{key}}.md` means your home directory: `$HOME/dori-reports/{{key}}.md` on sh, `$env:USERPROFILE\dori-reports\{{key}}.md` on PowerShell. Create the directory if it is missing.

- **Milestone** — `status: report`, a blank line, one line with what happened and its evidence.
- **Blocker** — `status: waiting`, a blank line, then `WAITING: <blocker>` in one line.
- **READY** — `status: ready`, then one `evidence: <link>` line per link (at least one: a commit, a file, a command), a blank line, then your final answer as written:

```
status: ready
evidence: docs/example.md
evidence: commit 1a2b3c4

The final answer. Repeat each rN from the brief as served, handed-off: <to whom>, or unmet: <reason>.
```

Only `status:` and `evidence:` lines belong above the blank line; everything below it is your answer. Writing the same text again is harmless, and a changed body is recorded as a new report. At READY, repeat each `rN` from the brief as `served`, `handed-off: <to whom>`, or `unmet: <reason>`; no `waiting` and no `skipped` at READY. Keep citation and inference apart: cite what you ran or read (command output, `path:line`, commit), label your own reading `inference`, and say `record is silent` where the record does not answer a why rather than supplying a reason.

Printing the same lines in this pane is welcome, but terminal output alone is not delivery: the hub may not read this pane, and the report file is what reaches the lead.

- Never close your own pane; the lead closes it. Messages from the lead or duty arrive in this pane as prompts: answer them, then continue.
- Never kill host-wide processes: end only a target whose identity (pid and OS start time) you have confirmed.
- A lane stops at {{laneCeiling}}, whichever comes first. At the ceiling: finish or back out the current atomic step, start nothing new, pause safely below, and print the `ceiling: <time used> / <tokens used> of {{laneCeiling}}` line plus a checkpoint (intent, what is done and verified, what is unverified, the exact next action, key files, gotchas) in your terminal output, then end the turn.
