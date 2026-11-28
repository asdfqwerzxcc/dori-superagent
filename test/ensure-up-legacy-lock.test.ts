import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEnsureUp } from "../src/supervisors/ensure-up.ts";

const homeWithState = (): string => {
  const home = mkdtempSync(join(tmpdir(), "dori-legacy-lock-"));
  mkdirSync(join(home, "state"), { recursive: true });
  return home;
};

const countingUp = (): { calls: () => number; up: () => Promise<{ code: number; detail: string }> } => {
  let calls = 0;
  return {
    calls: () => calls,
    up: async () => {
      calls += 1;
      return { code: 0, detail: "" };
    },
  };
};

describe("the one ensure-up admission gate", () => {
  test("a live pid in the legacy lock is ignored: the lock directory is the only gate", async () => {
    const home = homeWithState();
    writeFileSync(join(home, "state", "ensure-up.lock"), JSON.stringify({ pid: process.ppid, at: Date.now() }));
    const counted = countingUp();
    const lines: string[] = [];
    await runEnsureUp({ home, once: true, up: counted.up, log: (l) => lines.push(l) });
    expect(counted.calls()).toBe(1);
    expect(lines.join("\n")).not.toContain("already running");
    expect(existsSync(join(home, "state", "ensure-up.lock"))).toBe(false);
  });

  test("a live lock-directory owner keeps a second loop from opening a second lead", async () => {
    const home = homeWithState();
    const lock = join(home, "state", "plugins", "ensure-up.lock");
    mkdirSync(`${lock}.d`, { recursive: true });
    writeFileSync(
      join(`${lock}.d`, "owner.json"),
      JSON.stringify({ version: 1, token: "otherowner", pid: process.ppid, at: Date.now(), startedAt: null }),
    );
    const counted = countingUp();
    const lines: string[] = [];
    await runEnsureUp({ home, once: true, up: counted.up, log: (l) => lines.push(l) });
    expect(counted.calls()).toBe(0);
    expect(lines.join("\n")).toContain("already running in another child");
  });
});
