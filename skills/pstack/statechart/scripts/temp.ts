import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The same one-root rule the rest of the repo uses: <DORI_HOME>/state/test-tmp, or DORI_TEST_TMP (a relative value
// under DORI_HOME). The skill ships on its own, so the rule is repeated here rather than imported from src/.
export const tempRoot = (env: NodeJS.ProcessEnv = process.env): string => {
  const home = env["DORI_HOME"]?.trim() || path.join(os.homedir(), ".dori");
  const given = env["DORI_TEST_TMP"]?.trim();
  if (given !== undefined && given !== "") return path.isAbsolute(given) ? given : path.join(home, given);
  return path.join(home, "state", "test-tmp");
};

let run: string | undefined;

const openRun = (): string => {
  if (run !== undefined) return run;
  const root = tempRoot();
  fs.mkdirSync(root, { recursive: true });
  const dir = path.join(root, `statechart-${Date.now().toString(36)}`);
  fs.mkdirSync(dir, { recursive: true });
  // A check a test left running can hold a file for a moment (Windows); what survives the retries waits for
  // `dori test-tmp prune`. node:test has no global hook, so the exit handler is the one place a run ends.
  process.on("exit", () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch { }
      if (!fs.existsSync(dir)) return;
    }
  });
  run = dir;
  return dir;
};

export const tempDir = (prefix = "statechart-"): string => fs.mkdtempSync(path.join(openRun(), prefix));
