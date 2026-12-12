// The skill's suite keeps the main suite's one-root rule without importing across packages: every fixture directory
// lands under <DORI_HOME>/state/test-tmp/<suite>-<runId>, DORI_TEST_TMP overrides (a relative value under DORI_HOME),
// and the run's directory is removed when the process exits. bunfig.toml preloads this module so one run directory
// serves every test file.
import { afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const home = homedir();
const doriHome = process.env["DORI_HOME"]?.trim() || join(home, ".dori");
const given = process.env["DORI_TEST_TMP"]?.trim();

export const tempRoot =
  given === undefined || given === ""
    ? join(doriHome, "state", "test-tmp")
    : isAbsolute(given)
      ? given
      : join(doriHome, given);

mkdirSync(tempRoot, { recursive: true });

export const runDir = join(tempRoot, `dori-mode-${Date.now().toString(36)}`);
mkdirSync(runDir, { recursive: true });

export const tempDir = (prefix = "dori-test-"): string => mkdtempSync(join(runDir, prefix));

// A child a test started may still hold a file when the process exits (Windows); a directory that survives the
// retries is left for `dori test-tmp prune` rather than retried forever. The hook covers a normal end of the run and
// the exit handler the rest, because a preload's `afterAll` is what the main suite proved reliable.
const drain = (): void => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(runDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {}
    if (!existsSync(runDir)) return;
    Bun.sleepSync(200);
  }
};

afterAll(drain);
process.on("exit", drain);
