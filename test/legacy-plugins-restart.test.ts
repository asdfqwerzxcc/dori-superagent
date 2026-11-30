import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { restartLines, restartSupervisors } from "../src/supervisor-restart.ts";
import type { SupervisorHealth } from "../src/supervisors.ts";
import { homeWithState } from "./supervisor-fixtures.ts";

describe("dori restart and the legacy cleanup", () => {
  test("the cleanup runs before the kill and an unverified pid fails the verdict", async () => {
    const home = homeWithState();
    writeFileSync(
      join(home, "state", "plugins.json"),
      JSON.stringify({ disabled: ["update-check", "discord-supervision"] }),
    );
    const units = ["discord-gateway", "duty", "loop", "ensure-up"];
    const health: SupervisorHealth[] = [
      {
        name: "supervisor",
        pid: process.pid,
        alive: true,
        units: units.map((name) => ({ name, pid: process.pid, alive: true })),
      },
      { name: "watchdog", pid: process.pid, alive: true, units: [] },
    ];
    let cleaned = 0;
    const result = await restartSupervisors(home, {
      timeoutMs: 1_000,
      io: {
        kill: async () => [4242],
        cleanup: async () => {
          cleaned += 1;
          return {
            lines: ["LEGACY_PLUGIN gateway-catchup killed=4242 unverified=5555 removed=0"],
            killed: [4242],
            unverified: [5555],
            found: true,
          };
        },
        sleep: async () => {},
        now: () => 1_000_000,
        ensure: async () => [],
        health: () => health,
        waitFresh: async () => true,
        waitEnsureUp: async () => ({ pid: process.pid, alive: true }),
        waitUnit: async () => true,
        dedupe: async () => ({ kept: process.pid, killed: [] }),
      },
    });
    expect(cleaned).toBeGreaterThan(0);
    expect(result.killed).toContain(4242);
    expect(result.ok).toBe(false);
    expect(restartLines(result, "headless").join("\n")).toContain("LEGACY_PLUGIN gateway-catchup");
    expect(result.missing).toContain("legacy unverified=5555");
  });
});
