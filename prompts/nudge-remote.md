[duty -> {{key}}] You have been idle for {{minutes}} minutes with no READY on record.
- If the deliverable is done: write `dori-reports/{{key}}.md` under your home directory with `status: ready`, one `evidence: <link>` line per link, a blank line, then your final answer; repeat each rN from the brief as served, handed-off, or unmet.
- If you are blocked outside this pane: write the same file with `status: waiting`, a blank line, then `WAITING: <blocker>` in one line.
- Otherwise continue the work now and write a `status: report` line to that file when the next step is done.
The hub reads that file over hc, so no `dori` command exists on this machine.
