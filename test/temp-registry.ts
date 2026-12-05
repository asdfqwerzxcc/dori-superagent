import { afterAll, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Loaded as a bun test preload, so its hooks reach every file in the run: hooks in a module that tests merely
// import apply to the first importing file only, and the rest of the run keeps leaking.
const hostTemp = tmpdir();
const runRoot = mkdtempSync(join(hostTemp, "dori-run-"));
const perTest: string[] = [];
let inTest = false;

const remove = (dir: string): void => {
  // A child process a test spawned can hold a file for a moment (Windows); a directory that survives three
  // retries is left for `bun run prune:temp` rather than turned into a test failure.
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
};

// A directory opened while a test runs is owned by that test and removed when it ends. One opened at the module or
// describe level (runtime-select's `both = pathWith(...)`) belongs to no single test, so it goes under the run root,
// which the process removes once every file has finished.
export const tempDir = (prefix = "dori-test-"): string => {
  const dir = mkdtempSync(join(inTest ? hostTemp : runRoot, prefix));
  if (inTest) perTest.push(dir);
  return dir;
};

/** How many test directories still wait for their hook: a test asserts on it to prove the drain. */
export const ownedCount = (): number => perTest.length;

beforeEach(() => {
  inTest = true;
});
afterEach(() => {
  inTest = false;
  for (const dir of perTest.splice(0)) remove(dir);
});
afterAll(() => remove(runRoot));
