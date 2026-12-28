import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

// The landmines testing rules in scripts/oxlint/ (each file's header names its origin and license), ratcheted per
// file: each file's count must match the baseline exactly. A rise fails, and so does a drop until the baseline is
// lowered in the same change, so a removed site cannot come back. The separate Bun lint config
// limits the baseline to the testing rules and their disable comments.
export const RATCHET_RULES = [
  "dori-testing/no-fixed-sleep",
  "dori-testing/no-flake-masking",
  "dori-testing/no-module-mock",
] as const;

// A disable comment hides a finding from the linter, so it is counted as an extra value: one that
// names one of the ratcheted rules, or a bare one that turns every rule off for its line or file.
export const SUPPRESSION = "disable-directive";

export type Counts = Readonly<Record<string, Readonly<Record<string, number>>>>;

type Diagnostic = {
  readonly code?: string | null;
  readonly filename: string;
  readonly message?: string;
};

const ruleOf = (code: string): string => {
  const rule = code.replace(/^([a-z-]+)\(([a-z-]+)\)$/, "$1/$2");
  if (rule === `dori-testing/${SUPPRESSION}`) return SUPPRESSION;
  if (!RATCHET_RULES.some((name) => name === rule)) throw new Error(`Unexpected ratchet diagnostic: ${code}`);
  return rule;
};

export const countByFile = (diagnostics: readonly (Diagnostic & { readonly code: string })[], root: string): Counts => {
  const counts: Record<string, Record<string, number>> = {};
  for (const { code, filename } of diagnostics) {
    const file = relative(root, resolve(root, filename)).split(sep).join("/");
    const rule = ruleOf(code);
    const perFile = counts[file] ?? {};
    perFile[rule] = (perFile[rule] ?? 0) + 1;
    counts[file] = perFile;
  }
  return counts;
};

export type Change = {
  readonly file: string;
  readonly rule: string;
  readonly before: number;
  readonly after: number;
};

export const compare = (baseline: Counts, current: Counts) => {
  const increases: Change[] = [];
  const decreases: Change[] = [];
  const files = new Set([...Object.keys(baseline), ...Object.keys(current)]);
  for (const file of [...files].toSorted()) {
    for (const rule of [...RATCHET_RULES, SUPPRESSION]) {
      const before = baseline[file]?.[rule] ?? 0;
      const after = current[file]?.[rule] ?? 0;
      if (after > before) increases.push({ file, rule, before, after });
      if (after < before) decreases.push({ file, rule, before, after });
    }
  }
  return { increases, decreases };
};

const sorted = (counts: Counts): Counts =>
  Object.fromEntries(
    Object.keys(counts)
      .toSorted()
      .map((file) => [
        file,
        Object.fromEntries(Object.entries(counts[file] ?? {}).toSorted(([a], [b]) => a.localeCompare(b))),
      ]),
  );

// The tracked JS/TS sources. Vendored skills are third-party code: their findings and disable comments are the
// vendor's debt, so they never enter a count whose baseline records ours.
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;
const VENDORED = /^skills\/pstack\//;
export const ratchetedFiles = (files: readonly string[]): string[] =>
  files.filter((file) => SOURCE.test(file) && !VENDORED.test(file));

const CONFIG = "scripts/lint-ratchet.oxlintrc.json";

const run = (root: string, command: string, args: readonly string[]) =>
  spawnSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });

// Exercise the same Bun executable, plugin config and JSON reporter in the gate and its rule fixtures.
export const lintBatch = (root: string, files: readonly string[]) => {
  const result = run(root, process.execPath, [
    "lint",
    "--no-script",
    "-c",
    CONFIG,
    // No ignore file (.eslintignore, --ignore-path) may hide a tracked file from the count.
    "--no-ignore",
    // Report both the disable directive and the violation, even for file-wide disables.
    "--no-inline-config",
    "--format",
    "json",
    ...files,
  ]);
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1)
    throw new Error(`bun lint failed (status ${String(result.status)}): ${result.stderr}`);
  const parsed: { readonly diagnostics: readonly Diagnostic[]; readonly number_of_files: number } = JSON.parse(
    result.stdout,
  );
  if (!Number.isInteger(parsed.number_of_files) || parsed.number_of_files < 0 || parsed.number_of_files > files.length)
    throw new Error(`bun lint returned an invalid file count: ${parsed.number_of_files}`);
  // --no-ignore does not reach a config's ignorePatterns.
  return { diagnostics: parsed.diagnostics, skipped: files.length - parsed.number_of_files };
};

// A diagnostic with no rule code is a parse error: that file's findings cannot be counted. A file
// Bun was given but did not lint (`skipped`) cannot be counted either.
type Lint = { readonly counts: Counts; readonly unparsed: readonly string[]; readonly skipped: number };

export const lint = (root: string): Lint => {
  const listed = run(root, "git", ["ls-files", "-z"]);
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const files = ratchetedFiles(listed.stdout.split("\0")).filter((file) => existsSync(join(root, file)));
  const diagnostics: Diagnostic[] = [];
  let skipped = 0;
  // Batches keep each argv under the OS limit.
  for (let start = 0; start < files.length; start += 2000) {
    const batch = lintBatch(root, files.slice(start, start + 2000));
    diagnostics.push(...batch.diagnostics);
    skipped += batch.skipped;
  }
  const ruled = diagnostics.flatMap((diagnostic) =>
    typeof diagnostic.code === "string" ? [{ ...diagnostic, code: diagnostic.code }] : [],
  );
  const unparsed = diagnostics
    .filter((diagnostic) => typeof diagnostic.code !== "string")
    .map((diagnostic) => `${diagnostic.filename}: ${diagnostic.message ?? "parse error"}`);
  return { counts: countByFile(ruled, root), unparsed, skipped };
};

const main = () => {
  const root = resolve(import.meta.dirname, "..");
  const baselinePath = join(root, "scripts/lint-ratchet.baseline.json");
  const { counts: current, unparsed, skipped } = lint(root);
  if (unparsed.length > 0) {
    for (const line of unparsed) console.error(line);
    console.error("lint-ratchet: a file that fails to parse cannot be counted; fix the syntax first.");
    process.exit(1);
  }
  if (skipped > 0) {
    console.error(
      `lint-ratchet: bun lint skipped ${skipped} tracked file(s), so their counts would drop silently; remove the ignorePatterns entry and exclude files in ratchetedFiles instead.`,
    );
    process.exit(1);
  }
  if (process.argv.includes("--update")) {
    // Lowering is the only routine update: raising a count needs the explicit flag, so following
    // the "lower the baseline" advice can never also lock in new findings.
    if (existsSync(baselinePath) && !process.argv.includes("--allow-increase")) {
      const { increases } = compare(JSON.parse(readFileSync(baselinePath, "utf8")), current);
      for (const { file, rule, before, after } of increases)
        console.error(`${file}: ${rule} went up from ${before} to ${after}`);
      if (increases.length > 0) {
        console.error("lint-ratchet: --update only lowers counts; fix the new findings (or pass --allow-increase).");
        process.exit(1);
      }
    }
    writeFileSync(baselinePath, `${JSON.stringify(sorted(current), null, 2)}\n`);
    console.log(`lint-ratchet: baseline written for ${Object.keys(current).length} files`);
    return;
  }
  const baseline: Counts = JSON.parse(readFileSync(baselinePath, "utf8"));
  const { increases, decreases } = compare(baseline, current);
  for (const { file, rule, before, after } of increases)
    console.error(`${file}: ${rule} went up from ${before} to ${after}`);
  for (const { file, rule, before, after } of decreases)
    console.error(`${file}: ${rule} went down from ${before} to ${after}; lower the baseline in this change`);
  if (increases.length > 0)
    console.error(`lint-ratchet: new code must not add ${RATCHET_RULES.join(", ")} or a disable comment for them.`);
  if (decreases.length > 0 && increases.length === 0)
    console.error(
      "lint-ratchet: run `bun run lint:ratchet:update` and commit the baseline, so removed sites cannot come back.",
    );
  if (increases.length > 0 || decreases.length > 0) process.exit(1);
  console.log("lint-ratchet: every count matches the baseline");
};

if (import.meta.main) main();
