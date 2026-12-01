# Per-family prompt addenda

Cheap-tier lanes get a short addendum tuned to their model family. The tune is opt-in at start and stays only while a
before/after metric pair says it helps.

## Selection

`dori start <key> --brief <file> --model <model> [--category <category>]` records `model`, `category` and the injected
`addendum` on the lane record (`<home>/lanes/<key>.json`). The main `dori start` runtime is terminal, so it passes
`--model <model>` in the agent command. `--category` is dori-side only.

The rendered prompt is the brief, then the lane footer, then `prompts/families/<family>.md` when all three hold:

- `--model` names a known family (`deepseek`, `glm`, `kimi`, `qwen`, `gpt`, `claude`) — the last path segment decides it;
- `--category` is not a high tier (`deep-high`, `ultrabrain`, `architect`) — the top tier gets goals, not shackles;
- the family file exists and is readable in the prompts directory.

Otherwise the lane prompt is unchanged: no model, an unknown family, a high tier, or a missing/unreadable file is a
no-op. The lane log records the chosen family once at start, and `addendum` records the family that was actually
injected. A migrated lane keeps its addendum because the handoff footer is rebuilt from the lane record's
`addendum`, and the replacement command carries the lane's `--model`.

The lead passes `--model` per lane (see `prompts/lead.md`). The hourly loop reads the optional `laneModel` and
`laneCategory` from `<home>/config.json`; without them it starts lanes with no model, exactly as before.

## Scope

The tune applies to lanes opened by `dori start`. The vendored Dori-mode skill's separate `launch` path
(`skills/dori-mode/scripts/src/launch.ts`) is out of scope for this tune: it has its own footer and registry and no
category, so it neither injects the addendum nor feeds the main metric's tuned cohort. A future change can port it.

## The files

`prompts/families/<family>.md` holds 3-6 short imperative instructions derived from observed gate findings: read the
brief's checks before editing, plan the diff in one paragraph, test-first for changed behaviour, no scope drift, report
the exact command output. Keep them host-neutral: no product, OS, shell, or path names.

Each file starts with `<!-- since: <sha> (initial baseline, no pair yet) -->`: the base commit the tune was introduced
on. The initial six are the baseline and have no pair yet; the marker is stripped when the file is injected, so it never
reaches the lane prompt or the reviewer. When a tune changes, update the marker to the base of the change that carries
its pair.

## The metric

`bun scripts/family-metric.ts --root "$DORI_HOME" [--from YYYY-MM-DD] [--to YYYY-MM-DD]`

Reads lane records from `<home>/lanes/*.json`; a home with no current records falls back to `<home>/state/lanes/*.json`.
When both hold the same key, the current record wins and a missing `model`/`addendum`/start is filled from the legacy
record; legacy-only keys are ignored once current records exist. Lane gate receipts come from
`<home>/receipts/lane_<key>@<sha>.json`; `*.diagnostic.json` is not a receipt.

Prints one row per family, grouping by the lane's recorded `addendum` (a lane without one is `unknown`, because the tune
was skipped or never existed). Receipts are joined by lane key and count only from the lane's start, so a restarted
key's older receipts never join the new run; the receipt's head is the reviewed tip, not a join key. Prints:

- **lanes** — lane records started in the range;
- **roundsToClear** — median count of receipts up to and including the first CLEAR (lanes that cleared only);
- **blocks** — BLOCK receipts of lanes started in the range;
- **failedGates** — legacy reviewer-failure receipts (`reviewer_timeout`, `reviewer_empty`, `review_partial`) of those
  lanes;
- **medianDuration** — median time from lane start to READY (or the old claim) for lanes that reached it.

## Keep rule

The initial six files are the baseline: they ship without a pair. Any later change to a family file stays only if the
metric pair improves on the same brief set. Run the metric over the window before the change and the window after it,
with the same brief set and comparable lane counts, and keep the change only when `roundsToClear`, `blocks`, or
`failedGates` improve and `medianDuration` does not regress. Record both runs (date ranges and the printed rows) in the
PR that changes the file. A change with no pair, or a pair that does not improve, is reverted.

## Reviewers

The reviewer contract is the rendered lane brief without the `## Family addendum` section: the tune is procedural
tuning, not part of the lane's contract, so it never changes the gate's standard or the metric pair. Reviewers see the
brief and the lane footer only.

## Revert

`git revert <sha>` the commit that changed the family file, or restore the previous file with
`git checkout <sha>^ -- prompts/families/<family>.md`. Re-run the metric over the same windows to confirm the numbers
return to the before row. Do not hand-edit a tune without a new pair.
