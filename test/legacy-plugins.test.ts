import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupLegacyPlugins, startLegacyCleanup } from "../src/plugins/legacy.ts";
import { superviseHome } from "../src/supervise-home.ts";

const homeWithPlugins = (): string => {
  const home = mkdtempSync(join(tmpdir(), "dori-legacy-plugins-"));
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

describe("stopping the pre-merge Discord plugin processes", () => {
  test("start-time-matched holders and contenders of both old names are killed and their files removed", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "gateway-catchup", 4242, 1_000_000);
    fakeHome(home, "silence-check", 5555, 2_000_000);
    write(home, "silence-check.contenders/6666.json", { pid: 6666, at: 2_000_000 });
    const alive = new Set([4242, 5555, 6666]);
    const starts = new Map([
      [4242, 1_000_000],
      [5555, 2_000_000],
      [6666, 2_000_000],
    ]);
    const killed: number[] = [];
    const result = await cleanupLegacyPlugins(home, {
      alive: (pid) => alive.has(pid),
      started: (pid) => starts.get(pid) ?? null,
      kill: (pid) => {
        killed.push(pid);
        alive.delete(pid);
        return true;
      },
      sleep: async () => {},
    });

    expect(killed.toSorted()).toEqual([4242, 5555, 6666]);
    expect(result.killed.toSorted()).toEqual([4242, 5555, 6666]);
    expect(result.unverified).toEqual([]);
    expect(result.lines).toHaveLength(2);
    expect(result.lines.join("\n")).toContain("LEGACY_PLUGIN gateway-catchup killed=4242 unverified=none removed=1");
    for (const path of [...pathsOf(home, "gateway-catchup"), ...pathsOf(home, "silence-check")])
      expect(existsSync(path)).toBe(false);
  });

  test("an unreadable start time is doubt: the pid is kept, reported unverified, and its files stay", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "gateway-catchup", 7777, 3_000_000);
    let kills = 0;
    const result = await cleanupLegacyPlugins(home, {
      alive: () => true,
      started: () => null,
      kill: () => {
        kills += 1;
        return true;
      },
      sleep: async () => {},
    });

    expect(kills).toBe(0);
    expect(result.killed).toEqual([]);
    expect(result.unverified).toEqual([7777]);
    expect(result.lines[0]).toContain("killed=none unverified=7777 removed=0");
    for (const path of pathsOf(home, "gateway-catchup")) expect(existsSync(path)).toBe(true);
  });

  test("a reused pid is not killed, and the stale files are removed", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "silence-check", 8888, 4_000_000);
    let kills = 0;
    const result = await cleanupLegacyPlugins(home, {
      alive: () => true,
      started: () => 9_000_000,
      kill: () => {
        kills += 1;
        return true;
      },
      sleep: async () => {},
    });

    expect(kills).toBe(0);
    expect(result.killed).toEqual([]);
    expect(result.unverified).toEqual([]);
    expect(result.lines[0]).toContain("killed=none unverified=none removed=1");
    for (const path of pathsOf(home, "silence-check")) expect(existsSync(path)).toBe(false);
  });

  test("a home with no old files logs nothing", async () => {
    const home = homeWithPlugins();
    const result = await cleanupLegacyPlugins(home);
    expect(result).toMatchObject({ found: false, killed: [], unverified: [], lines: [] });
  });

  test("a dead old pid is not killed and its files are removed", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "gateway-catchup", 1111, 1_000_000);
    let kills = 0;
    const result = await cleanupLegacyPlugins(home, {
      alive: () => false,
      started: () => null,
      kill: () => {
        kills += 1;
        return true;
      },
      sleep: async () => {},
    });
    expect(kills).toBe(0);
    expect(result.lines[0]).toContain("killed=none unverified=none removed=1");
    for (const path of pathsOf(home, "gateway-catchup")) expect(existsSync(path)).toBe(false);
  });

  test("a failed kill is reported unverified and the files stay", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "gateway-catchup", 2222, 1_000_000);
    const result = await cleanupLegacyPlugins(home, {
      alive: () => true,
      started: () => 1_000_000,
      kill: () => false,
      sleep: async () => {},
    });
    expect(result.unverified).toEqual([2222]);
    expect(result.lines[0]).toContain("killed=none unverified=2222 removed=0");
    for (const path of pathsOf(home, "gateway-catchup")) expect(existsSync(path)).toBe(true);
  });

  test("conflicting recorded starts are doubt: no kill and files stay", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "silence-check", 3333, 1_000_000);
    write(home, "silence-check.contenders/3333.json", { pid: 3333, at: 1_050_000 });
    let kills = 0;
    const result = await cleanupLegacyPlugins(home, {
      alive: () => true,
      started: () => 1_000_000,
      kill: () => {
        kills += 1;
        return true;
      },
      sleep: async () => {},
    });
    expect(kills).toBe(0);
    expect(result.unverified).toEqual([3333]);
    expect(result.lines[0]).toContain("killed=none unverified=3333 removed=0");
  });

  test("a conflict stays doubt when a later source matches the first start", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "gateway-catchup", 4444, 1_000_000);
    write(home, "gateway-catchup.lock", {
      version: 1,
      token: "t",
      pid: 4444,
      at: 1_000_000,
      startedAt: 1_002_000,
    });
    write(home, "gateway-catchup.lock.d/owner.json", {
      version: 1,
      token: "t",
      pid: 4444,
      at: 1_000_000,
      startedAt: 1_000_000,
    });
    let kills = 0;
    const result = await cleanupLegacyPlugins(home, {
      alive: () => true,
      started: () => 1_000_000,
      kill: () => {
        kills += 1;
        return true;
      },
      sleep: async () => {},
    });
    expect(kills).toBe(0);
    expect(result.unverified).toEqual([4444]);
    expect(result.lines[0]).toContain("killed=none unverified=4444 removed=0");
  });

  test("the supervisor start path prints the cleanup lines", async () => {
    const lines: string[] = [];
    let called = 0;
    const result = await startLegacyCleanup(
      "/unused",
      (line) => lines.push(line),
      async () => {
        called += 1;
        return {
          lines: ["LEGACY_PLUGIN silence-check killed=9 unverified=none removed=1"],
          killed: [9],
          unverified: [],
          found: true,
        };
      },
    );
    expect(called).toBe(1);
    expect(lines).toEqual(["LEGACY_PLUGIN silence-check killed=9 unverified=none removed=1"]);
    expect(result.killed).toEqual([9]);
  });

  test("dori up stops an old record before it ensures the stack", async () => {
    const home = homeWithPlugins();
    fakeHome(home, "gateway-catchup", 4242, 1_000_000);
    writeFileSync(join(home, "state", "ensure-up.off"), "");
    const alive = new Set([4242]);
    const logs: string[] = [];
    await superviseHome(home, {
      startMissing: false,
      health: [],
      wait: async () => ({ alive: false }),
      alive: (pid) => alive.has(pid),
      started: () => 1_000_000,
      kill: (pid) => {
        alive.delete(pid);
        return true;
      },
      sleep: async () => {},
      log: (line) => logs.push(line),
    });
    expect(logs.some((line) => line.includes("LEGACY_PLUGIN gateway-catchup killed=4242"))).toBe(true);
    expect(existsSync(join(home, "state", "plugins", "gateway-catchup.json"))).toBe(false);
  });
});
