import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPluginChild } from "../src/plugins/run.ts";
import { ensureUpRecord } from "../src/supervisors.ts";

const homeWithState = (): string => {
  const home = mkdtempSync(join(tmpdir(), "dori-plugin-nolock-"));
  mkdirSync(join(home, "state"), { recursive: true });
  return home;
};

describe("the ensure-up plugin child's first tick", () => {
  test("a live pid in the legacy pid-only lock is a mirror, never an admission gate", async () => {
    const home = homeWithState();
    // probe-plugin-nolock's shape: a dead holder's pid reused by a live parent.
    writeFileSync(
      join(home, "state", "ensure-up.lock"),
      JSON.stringify({ pid: process.ppid, at: Date.now() - 600_000 }),
    );
    // The tick then beats, sees the loop off, and returns, so the test raises no `dori up`.
    writeFileSync(join(home, "state", "ensure-up.off"), "");

    const code = await runPluginChild("ensure-up", { home, ticks: 1, sleep: async () => {} });

    expect(code).toBe(0);
    expect(existsSync(join(home, "state", "plugins", "ensure-up.tick"))).toBe(true);
    expect(existsSync(join(home, "state", "plugins", "ensure-up.lock.d", "owner.json"))).toBe(true);
    expect(existsSync(join(home, "state", "ensure-up-heartbeat"))).toBe(true);
    expect(ensureUpRecord(home)?.pid).toBe(process.pid);
    expect((JSON.parse(readFileSync(join(home, "state", "ensure-up.lock"), "utf8")) as { pid: number }).pid).toBe(
      process.pid,
    );
  });
});
