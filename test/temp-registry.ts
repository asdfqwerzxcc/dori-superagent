import { afterAll, afterEach, beforeEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openRun, testTmpRoot } from "../src/test-tmp.ts";

// Loaded as a bun test preload, so its hooks reach every file in the run: hooks in a module that tests merely
// import apply to the first importing file only, and the rest of the run keeps leaking.
const root = testTmpRoot();
const runRoot = openRun("bun", { root });
// The run directory is the process's whole temp world: TMPDIR/TEMP/TMP point inside it, so a child's scratch file or
// a browser profile (Bun's `*.bun-chrome`) lands under the managed root and leaves with the run.
process.env["DORI_TEST_TMP"] = root;
for (const key of ["TMPDIR", "TEMP", "TMP"] as const) process.env[key] = runRoot;
const perTest: string[] = [];
let inTest = false;

const remove = (dir: string): void => {
  // A child process a test spawned can hold a file for a moment (Windows); a directory that survives three retries is
  // left for `dori test-tmp prune` rather than turned into a test failure.
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
};

// A core or a daemon a test started may take a moment to close after its own hooks ran: retry before giving the
// directory up to the prune.
async function drain(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    remove(dir);
    if (!existsSync(dir)) return;
    await Bun.sleep(200);
  }
}

process.on("exit", () => remove(runRoot));

// A directory opened while a test runs is owned by that test and removed when it ends. One opened at the module or
// describe level (runtime-select's `both = pathWith(...)`) belongs to no single test, so it goes under the run root,
// which the process removes once every file has finished.
export const tempDir = (prefix = "dori-test-"): string => {
  const dir = mkdtempSync(join(runRoot, prefix));
  if (inTest) perTest.push(dir);
  return dir;
};

/** How many test directories still wait for their hook: a test asserts on it to prove the drain. */
export const ownedCount = (): number => perTest.length;

/** The run's own directory, which the environment points at: a test proves nothing escapes it. */
export const tempRunDir = (): string => runRoot;

beforeEach(() => {
  inTest = true;
});

afterEach(() => {
  inTest = false;
  for (const dir of perTest.splice(0)) remove(dir);
});

afterAll(async () => {
  await drain(runRoot);
});
