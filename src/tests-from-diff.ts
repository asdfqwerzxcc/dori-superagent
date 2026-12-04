// Diff -> test selection: naming convention first, then imports, then one reverse hop (a module that imports the
// change, and the tests that import that module). Deterministic: same diff and same checkout give the same list.

import { Glob } from "bun";
import { posix } from "node:path";

/** `indirect` is the one reverse hop: test -> module that imports the change -> changed module. */
export type Via = "convention" | "import" | "indirect";

export type Selection = { readonly file: string; readonly via: Via; readonly from: string };

/** Injected so tests can describe a repo without touching disk. */
export type Repo = {
  readonly tests: readonly string[];
  readonly sources: readonly string[];
  readonly read: (file: string) => string | undefined;
};

export type SelectResult = {
  readonly changed: readonly string[];
  readonly selected: readonly Selection[];
  /** Changed sources no test reaches, in diff order, and the tests closest to them by name. */
  readonly unmatched: readonly string[];
  readonly closest: readonly string[];
};

const RANK: Record<Via, number> = { convention: 0, import: 1, indirect: 2 };

/** `src/x.ts` and `bin/x.ts` are sources; docs, evidence, tests and configs never select anything. */
export const isSourceChange = (file: string): boolean => /^(?:src|bin)\/.+\.ts$/.test(file) && !file.endsWith(".d.ts");

/** A module key: repo-relative, forward slashes, no `.ts` and no trailing `/index`. */
const keyOf = (file: string): string =>
  posix
    .normalize(file.replace(/\\/g, "/"))
    .replace(/\.ts$/, "")
    .replace(/\/index$/, "");

/** The file name stem the convention map uses: `src/area/x.ts` -> `x`, `src/x/index.ts` -> `x`. */
export const stemOf = (file: string): string => keyOf(file.replace(/^(?:src|bin)\//, ""));

/** `test/x.test.ts` and `test/x-*.test.ts` for `src/x.ts`; only the exact name for `src/x/index.ts`. */
export function conventionTests(file: string, tests: readonly string[]): string[] {
  if (!file.startsWith("src/")) return [];
  const base = stemOf(file).split("/").at(-1) ?? "";
  if (base === "") return [];
  const exact = `test/${base}.test.ts`;
  const alsoGlob = !file.endsWith("/index.ts");
  return tests.filter((test) => {
    if (test === exact) return true;
    if (!alsoGlob) return false;
    const name = test.slice(test.lastIndexOf("/") + 1);
    return name.startsWith(`${base}-`) && name.endsWith(".test.ts");
  });
}

/** Static `from "..."`, side-effect `import "..."` and dynamic `import("...")` specifiers, in file order. */
export function importsOf(text: string): string[] {
  const pattern = /\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s+["']([^"']+)["']/g;
  return [...text.matchAll(pattern)].map((m) => m[1] ?? m[2] ?? m[3] ?? "").filter((spec) => spec !== "");
}

/** Every repo-relative module a specifier can name: resolved from the importer, and as a bare `src/<name>`. */
export function specifierTargets(fromFile: string, spec: string): string[] {
  if (spec.startsWith(".")) return [keyOf(posix.join(posix.dirname(fromFile), spec))];
  return [keyOf(spec), keyOf(posix.join("src", spec))];
}

/** Words of a file name, so `family-metric` and `test/family-metric.test.ts` share two. */
const words = (file: string): string[] =>
  file
    .slice(file.lastIndexOf("/") + 1)
    .replace(/\.ts$/, "")
    .split(/[-_.]/)
    .filter((word) => word !== "" && word !== "test");

/** Name words are the only hint left for a source no test imports: up to three tests, else the first alphabetically. */
export function closestCandidates(tests: readonly string[], unmatched: readonly string[]): string[] {
  if (unmatched.length === 0) return [];
  const wanted = new Set(unmatched.flatMap(words));
  const scored = tests
    .map((test) => [test, words(test).filter((word) => wanted.has(word)).length] as const)
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return (scored.length > 0 ? scored.map(([test]) => test) : [...tests].sort()).slice(0, 3);
}

export function selectTests(changedInput: readonly string[], repo: Repo): SelectResult {
  const changed = [...new Set(changedInput.map((file) => file.replace(/\\/g, "/")))].filter(isSourceChange);
  const changedKeys = new Map(changed.map((file) => [keyOf(file), file] as const));
  const texts = new Map<string, string | undefined>();
  const textOf = (file: string): string => {
    if (!texts.has(file)) texts.set(file, repo.read(file));
    return texts.get(file) ?? "";
  };
  const targetsOf = (file: string): string[] => [
    ...new Set(importsOf(textOf(file)).flatMap((spec) => specifierTargets(file, spec))),
  ];
  const testTargets = new Map(repo.tests.map((test) => [test, targetsOf(test)] as const));

  const picked = new Map<string, Selection>();
  const pick = (file: string, via: Via, from: string): void => {
    const before = picked.get(file);
    if (before === undefined || RANK[via] < RANK[before.via]) picked.set(file, { file, via, from });
  };
  const reached = new Set<string>();
  const fromsOf = (targets: readonly string[], table: ReadonlyMap<string, string>): string[] => [
    ...new Set(targets.map((target) => table.get(target)).filter((file) => file !== undefined)),
  ];

  for (const changedFile of changed) {
    const tests = conventionTests(changedFile, repo.tests);
    if (tests.length > 0) reached.add(changedFile);
    for (const test of tests) pick(test, "convention", changedFile);
  }

  for (const test of repo.tests) {
    const froms = fromsOf(testTargets.get(test) ?? [], changedKeys);
    if (froms.length === 0) continue;
    for (const from of froms) reached.add(from);
    pick(test, "import", froms[0]!);
  }

  // One reverse hop: modules that import a changed file, then the tests that import those modules.
  const dependents = new Map<string, string[]>();
  for (const source of repo.sources) {
    const key = keyOf(source);
    if (changedKeys.has(key)) continue;
    const froms = fromsOf(targetsOf(source), changedKeys);
    if (froms.length > 0) dependents.set(key, froms);
  }
  for (const test of repo.tests) {
    if (picked.has(test)) continue;
    const froms = [...new Set((testTargets.get(test) ?? []).flatMap((target) => dependents.get(target) ?? []))];
    if (froms.length === 0) continue;
    for (const from of froms) reached.add(from);
    pick(test, "indirect", froms[0]!);
  }

  const selected = [...picked.values()].sort((a, b) => a.file.localeCompare(b.file));
  const unmatched = changed.filter((file) => !reached.has(file));
  return { changed, selected, unmatched, closest: closestCandidates(repo.tests, unmatched) };
}

export function repoFiles(root: string): { tests: string[]; sources: string[] } {
  const scan = (pattern: string): string[] =>
    [...new Glob(pattern).scanSync({ cwd: root, onlyFiles: true })].map((file) => file.replace(/\\/g, "/")).sort();
  return {
    tests: scan("test/**/*.test.ts"),
    sources: [...scan("src/**/*.ts"), ...scan("bin/**/*.ts")].filter(isSourceChange),
  };
}
