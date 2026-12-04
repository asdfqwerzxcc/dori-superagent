// `dori tests`: turn a git diff into the test files it reaches and the bun line that runs them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Args, one } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import { type SelectResult, repoFiles, selectTests } from "./tests-from-diff.ts";

export const DEFAULT_RANGE = "origin/main...HEAD";

export type DiffSelection = {
  readonly root: string;
  readonly range: string;
  readonly result: SelectResult;
  readonly testFiles: number;
};

async function gitOut(d: Deps, cwd: string, argv: readonly string[], what: string): Promise<string> {
  const r = await d.exec("git", ["-C", cwd, ...argv]);
  if (r.code !== 0) throw new Refusal(`${what}: ${(r.stderr || r.stdout).trim() || `git exited ${r.code}`}`);
  return r.stdout;
}

export async function selectFromDiff(d: Deps, cwd: string, range: string): Promise<DiffSelection> {
  const root = (await gitOut(d, cwd, ["rev-parse", "--show-toplevel"], "not a git checkout")).trim();
  const listed = await gitOut(d, root, ["diff", "--name-only", range], `git diff ${range} failed`);
  const changed = listed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const files = repoFiles(root);
  const read = (file: string): string | undefined => {
    try {
      return readFileSync(join(root, file), "utf8");
    } catch {
      return undefined; // a deleted file has no imports left to read
    }
  };
  return { root, range, result: selectTests(changed, { ...files, read }), testFiles: files.tests.length };
}

export function commandFor(result: SelectResult): string {
  return result.selected.length === 0 ? "bun test" : `bun test ${result.selected.map((entry) => entry.file).join(" ")}`;
}

export function render(selection: DiffSelection): string[] {
  const { range, result, testFiles } = selection;
  const lines = [`TESTS ${result.selected.length} of ${testFiles} for ${range}`];
  if (result.changed.length === 0) {
    lines.push("NO SOURCE CHANGES: docs, tests and configs select nothing");
  } else if (result.selected.length === 0) {
    lines.push(`NO TEST reaches ${result.unmatched.join(", ")}`);
    if (result.closest.length > 0) lines.push(`closest: ${result.closest.join(", ")}`);
  } else {
    const width = Math.min(Math.max(...result.selected.map((entry) => entry.file.length)), 48);
    for (const entry of result.selected)
      lines.push(`  ${entry.file.padEnd(width)}  ${entry.via.padEnd(10)}  ${entry.from}`);
    if (result.unmatched.length > 0) lines.push(`unreached: ${result.unmatched.join(", ")}`);
  }
  if (result.selected.length === 0) lines.push(`full suite: ${commandFor(result)}`);
  else lines.push(commandFor(result));
  return lines;
}

export function jsonOf(selection: DiffSelection): string {
  const { range, result, testFiles } = selection;
  return JSON.stringify(
    {
      range,
      testFiles,
      changed: result.changed,
      selected: result.selected,
      unmatched: result.unmatched,
      closest: result.closest,
      command: commandFor(result),
    },
    null,
    2,
  );
}

export async function runTests(d: Deps, a: Args): Promise<number> {
  if (a.pos.length > 1) throw new Refusal(`tests takes no arguments, got ${a.pos.slice(1).join(" ")}`);
  const range = one(a, "diff") ?? DEFAULT_RANGE;
  const selection = await selectFromDiff(d, process.cwd(), range);
  if (a.flags.has("json")) console.log(jsonOf(selection));
  else for (const line of render(selection)) console.log(line);
  return 0;
}
