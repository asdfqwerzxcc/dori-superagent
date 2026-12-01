# Per-family prompt addenda

Cheap-tier lanes get a short addendum tuned to their model family. The tune is opt-in at start and stays only while a
before/after metric pair says it helps.

## Selection

`dori start <key> --brief <file> --model <model> [--category <category>]` records `model` and `category` on the lane
record (`<home>/lanes/<key>.json`). The rendered prompt is the brief, then the lane footer, then
`prompts/families/<family>.md` when all three hold:

- `--model` names a known family (`deepseek`, `glm`, `kimi`, `qwen`, `gpt`, `claude`);
- `--category` is not a high tier (`deep-high`, `ultrabrain`, `architect`) — the top tier gets goals, not shackles;
- the family file exists in the prompts directory.

Otherwise the lane prompt is unchanged: no model, an unknown family, or a missing file is a no-op. The lane log records
the chosen family once at start. A migrated lane keeps its addendum because the handoff footer is rebuilt from the lane
record.

## The files

`prompts/families/<family>.md` holds 3-6 short imperative instructions derived from observed gate findings: read the
brief's checks before editing, plan the diff in one paragraph, test-first for changed behaviour, no scope drift, report
the exact command output. Keep them host-neutral: no product, OS, shell, or path names.

Each file starts with `<!-- since: <sha> -->`: the base commit the tune was validated against. When a tune changes,
update the marker to the base of the change that carries the new metric pair.

## The metric

`bun scripts/family-metric.ts --root "$DORI_HOME" [--from YYYY-MM-DD] [--to YYYY-MM-DD]`

Reads lane records from `<home>/lanes/*.json` (and `<home>/state/lanes/*.json` for older homes) and lane gate receipts
from `<home>/receipts/lane_<key>@<sha>.json`; `*.diagnostic.json` is not a receipt. Prints one row per family:

- **lanes** — lane records started in the range;
- **roundsToClear** — median count of receipts up to and including the first CLEAR (lanes that cleared only);
- **blocks** — BLOCK receipts in the range;
- **failedGates** — legacy reviewer-failure receipts (`reviewer_timeout`, `reviewer_empty`, `review_partial`);
- **medianDuration** — median time from lane start to READY (or the old claim) for lanes that reached it.

## Keep rule

A tune stays only if the metric pair improves on the same brief set. Run the metric over the window before the tune and
the window after it, with the same brief set and comparable lane counts, and keep the tune only when `roundsToClear`,
`blocks`, or `failedGates` improve and `medianDuration` does not regress. Record both runs (date ranges and the printed
rows) in the PR that changes the file. A tune with no pair, or a pair that does not improve, is reverted.

## Revert

`git revert <sha>` the commit that changed the family file, or restore the previous file with
`git checkout <sha>^ -- prompts/families/<family>.md`. Re-run the metric over the same windows to confirm the numbers
return to the before row. Do not hand-edit a tune without a new pair.
