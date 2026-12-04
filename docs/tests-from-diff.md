# Tests from a diff: `dori tests`

`dori tests [--diff <range>] [--json]` prints the test files a change reaches and one ready-to-run
`bun test ...` line. Selection is deterministic — naming convention, then imports, then one reverse hop — so the same
diff read in the same checkout always names the same files. Nothing is inferred by a model and no test is run to
decide the list. This carries the omh comparison's item #2; the context-budget item (#3) is not part of it.

## What it selects

1. Changed files come from `git diff --name-only <range>`; the range defaults to `origin/main...HEAD`. Only
   `src/**/*.ts` and `bin/**/*.ts` are sources. Docs, prompts, evidence files, tests and configs select nothing.
2. Convention: `src/x.ts` maps to `test/x.test.ts` and the `test/x-*.test.ts` glob; `src/x/index.ts` maps to
   `test/x.test.ts` only. The stem is the base name, so `src/supervisors/panes.ts` still looks for `test/panes*`.
3. Imports: every `test/**/*.test.ts` is scanned for static `from "..."`, side-effect `import "..."`, dynamic
   `import("...")` and re-export `from "..."`. A specifier resolves from the test file's directory (`../src/x.ts`) and,
   when bare, as `src/<specifier>` (`x`), so `<dir>`, `.ts` and `/index` spellings all reach the same module.
4. One reverse hop: a source that imports a changed module, then the tests that import that source, marked `indirect`.
   The hop stops there; there is no depth 3.
5. Each selected file is listed with how it was found (`convention`, `import`, `indirect`) and the changed source that
   led to it. When one test reaches several changed sources it appears once, credited to the first, and none of those
   sources is reported unreached.

## Output

Example output:

```
TESTS 2 of 193 for <range>
  test/cli-args.test.ts  convention  src/cli-args.ts
  test/board.test.ts     indirect    src/store-types.ts
bun test test/cli-args.test.ts test/board.test.ts
```

- `TESTS <n> of <total> for <range>` lets a lane compare the subset with the full suite at a glance.
- `unreached: <files>` lists changed sources that no test reaches. They stay visible rather than silently dropping.
- A diff with no source change prints `NO SOURCE CHANGES: docs, tests and configs select nothing`; a source no test
  reaches prints `NO TEST reaches <files>`, `closest: <tests>` (up to three by shared name words) and
  `full suite: bun test`. Both end with the full-suite command.
- `--json` prints `{ range, testFiles, changed, selected[], unmatched[], closest[], command }`, where each selected
  entry is `{ file, via, from }`. `command` is `bun test` when nothing is selected.

The printed `bun test <files>` line uses the selected paths; add `--timeout 20000` when the subset contains the slower
end-to-end tests, as `package.json` does for the full suite.

## Limits

- It is a static, name-and-import heuristic, not coverage. A test that exercises a module without importing it, or an
  integration path through a string, is not found; changed test files are not auto-selected because the brief's
  algorithm only maps sources to tests.
- `scripts/**` is not a source: a diff that touches only `scripts/` (and its tests) selects nothing. `src/**` and
  `bin/**` are the scope.
- The import scan is text-based: a commented-out import can select a test (a false positive is safer than a missed
  one), and `test/x-*.test.ts` can over-select a file that merely shares the prefix.
- A deleted source has no text left to scan; only the convention map still reaches its tests. Run the full suite when
  the selection is empty and the change is structural.

## Evidence (dori #39, `ef11f8e..05a3643`)

`dori tests --diff ef11f8e..05a3643` selected 84 of 193 test files and named one unreached source,
`src/lane-defaults.ts` (no test imports it and no convention test exists). The selected subset, run with
`bun test --timeout 20000 <84 files>`, ran 640 tests with 0 failures in 83 s. The full suite remains
`bun test --timeout 20000 ./test/ ./scripts/`.
