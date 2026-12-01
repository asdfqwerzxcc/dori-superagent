import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restartLines, restartSupervisors } from "../src/supervisor-restart.ts";
import { type SupervisorHealth, writeSupervisorRecord } from "../src/supervisors.ts";
import { superviseHome } from "../src/supervise-home.ts";
import { homeWithState } from "./supervisor-fixtures.ts";

const homeWithPlugins = (): string => {
  const home = mkdtempSync(join(tmpdir(), "dori-legacy-wiring-"));
  mkdirSync(join(home, "state", "plugins"), { recursive: true });
  return home;
};

const write = (home: string, path: string, value: unknown): void => {
  const target = join(home, "state", "plugins", path);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, JSON.stringify(value));
};

const fakeHome = (home: string, name: string, pid: number, startedAt: number): void => {
  write(home, `${name}.json`, { name, pid, startedAt, at: startedAt });
  write(home, `${name}.tick`, { pid, at: startedAt });
  write(home, `${name}.lock`, { version: 1, token: "t", pid, at: startedAt, startedAt });
  write(home, `${name}.lock.d/owner.json`, { version: 1, token: "t", pid, at: startedAt, startedAt });
  write(home, `${name}.contenders/${pid}.json`, { pid, at: startedAt });
};

const pathsOf = (home: string, name: string): string[] =>
  ["json", "tick", "lock", "lock.d", "contenders"].map((ext) => join(home, "state", "plugins", `${name}.${ext}`));

describe("dori restart and the legacy cleanup", () => {
  test("the cleanup runs after the kill and an unverified pid fails the verdict", async () => {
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
    const order: string[] = [];
    const result = await restartSupervisors(home, {
      timeoutMs: 1_000,
      io: {
        kill: async () => {
          order.push("kill");
          return [4242];
        },
        cleanup: async () => {
          order.push("cleanup");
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
    expect(order.slice(0, 2)).toEqual(["kill", "cleanup"]);
    expect(result.killed).toContain(4242);
    expect(result.ok).toBe(false);
    expect(restartLines(result, "headless").join("\n")).toContain("LEGACY_PLUGIN gateway-catchup");
    expect(result.missing).toContain("legacy unverified=5555");
  });
});

describe("dori up and the legacy cleanup", () => {
  test("a live pre-merge supervisor makes dori up skip the cleanup", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "gateway-catchup", 4242, 1_000_000);
    writeFileSync(join(home, "state", "ensure-up.off"), "");
    writeSupervisorRecord(home, {
      name: "supervisor",
      pid: 7777,
      startedAt: 1_000_000,
      units: [{ name: "gateway-catchup", pid: 4242, at: 1_000_000, startedAt: 1_000_000 }],
      at: 1_000_000,
    });
    const alive = new Set([4242, 7777]);
    const logs: string[] = [];
    let kills = 0;
    await superviseHome(home, {
      startMissing: false,
      health: [],
      wait: async () => ({ alive: false }),
      alive: (pid) => alive.has(pid),
      started: () => 1_000_000,
      kill: () => {
        kills += 1;
        return true;
      },
      sleep: async () => {},
      log: (line) => logs.push(line),
    });
    expect(kills).toBe(0);
    expect(logs.some((line) => line.includes("live_pre_merge_supervisor=1"))).toBe(true);
    for (const path of pathsOf(home, "gateway-catchup")) expect(existsSync(path)).toBe(true);
  });
});
