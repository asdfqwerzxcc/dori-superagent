import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { restartSupervisors } from "../src/supervisor-restart.ts";
import type { SupervisorHealth } from "../src/supervisors.ts";
import { homeWithState } from "./supervisor-fixtures.ts";

const CORE = ["discord-gateway", "duty", "loop"] as const;

function homeWithOnlyEnsureUpEnabled(): string {
  const home = homeWithState();
  writeFileSync(
    join(home, "state", "plugins.json"),
    JSON.stringify({ disabled: ["update-check", "discord-supervision"] }),
  );
  return home;
}

function healthWhereUnitsAreThisProcess(units: readonly string[]): SupervisorHealth[] {
  return [
    {
      name: "supervisor",
      pid: process.pid,
      alive: true,
      units: units.map((name) => ({ name, pid: process.pid, alive: true })),
    },
    { name: "watchdog", pid: process.pid, alive: true, units: [] },
  ];
}

describe("dori restart keeps the lead and duty single", () => {
  test("a restart leaves a healthy lead and the duty role untouched", async () => {
    const home = homeWithOnlyEnsureUpEnabled();
    writeFileSync(join(home, "roles.json"), JSON.stringify({ lead: "hc:t1", duty: "hc:t2" }));
    const result = await restartSupervisors(home, {
      timeoutMs: 1_000,
      io: {
        kill: async () => [11],
        dedupe: async () => ({ kept: process.pid, killed: [] }),
        ensure: async () => [],
        health: () => healthWhereUnitsAreThisProcess([...CORE, "ensure-up"]),
        waitFresh: async () => true,
        waitEnsureUp: async () => ({ pid: process.pid, alive: true }),
        waitUnit: async () => true,
        sleep: async () => {},
        now: () => 1_000,
      },
    });
    expect(result.ok).toBe(true);
    expect(result.killed).toEqual([11]);
    expect(JSON.parse(readFileSync(join(home, "roles.json"), "utf8"))).toEqual({ lead: "hc:t1", duty: "hc:t2" });
  });

  test("repeated restarts keep exactly one duty unit and the same duty role", async () => {
    const home = homeWithOnlyEnsureUpEnabled();
    writeFileSync(join(home, "roles.json"), JSON.stringify({ lead: "hc:t1", duty: "hc:t2" }));
    let now = 1_000;
    let kills = 0;
    let ensures = 0;
    const io = {
      kill: async () => {
        kills += 1;
        return [11];
      },
      dedupe: async () => ({ kept: process.pid, killed: [] }),
      ensure: async () => {
        ensures += 1;
        return [];
      },
      health: () => healthWhereUnitsAreThisProcess([...CORE, "ensure-up"]),
      waitFresh: async () => true,
      waitEnsureUp: async () => ({ pid: process.pid, alive: true }),
      waitUnit: async () => true,
      sleep: async () => {},
      now: () => now,
    };
    const first = await restartSupervisors(home, { timeoutMs: 1_000, io });
    now += 1_000;
    const second = await restartSupervisors(home, { timeoutMs: 1_000, io });
    expect(first.ok && second.ok).toBe(true);
    expect(kills).toBe(2);
    expect(ensures).toBe(2);
    expect(first.killed).toEqual([11]);
    expect(second.killed).toEqual([11]);
    expect(first.expected.filter((name) => name === "duty")).toHaveLength(1);
    expect(second.expected.filter((name) => name === "duty")).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(home, "roles.json"), "utf8"))).toEqual({ lead: "hc:t1", duty: "hc:t2" });
  });
});
