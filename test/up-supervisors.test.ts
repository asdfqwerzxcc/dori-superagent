import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { up } from "../src/cli-up.ts";
import type { Deps } from "../src/harness.ts";
import { processStartTimeMs } from "../src/process-liveness.ts";
import { superviseHome } from "../src/supervise-home.ts";
import { writeSupervisorRecord } from "../src/supervisors.ts";
import { World, href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

const stateDir = (home: string): string => join(home, "state");
const beat = (home: string, name: string): void => {
  writeFileSync(join(stateDir(home), name), new Date().toISOString());
};

/** Wires up's supervise seam to the real superviseHome with spies, so a test can count what would start. */
const realSupervise = (
  d: Deps,
  alive: (pid: number) => boolean,
  spawned: string[],
  slept: number[],
  onSpawn?: (entry: string) => void,
): Deps => {
  let clock = Date.now();
  return {
    ...d,
    supervise: (home, opts) =>
      superviseHome(home, {
        startMissing: opts?.startMissing ?? false,
        ...(opts?.log === undefined ? {} : { log: opts.log }),
        alive,
        spawn: (entry) => {
          spawned.push(entry);
          onSpawn?.(entry);
          return 1;
        },
        sleep: async (ms) => {
          slept.push(ms);
          clock += ms;
        },
        now: () => clock,
        wait: async () => ({ alive: false }),
      }),
  };
};

describe("dori up: supervised units", () => {
  test("loops supervised: no loop panes, the stale loop roles dropped, the supervisors asked to ensure the stack", async () => {
    const w = new World();
    const d = w.deps();
    const root = d.store.root;
    mkdirSync(stateDir(root), { recursive: true });
    beat(root, "supervisor-heartbeat");
    d.store.setRole("duty-loop", { runtime: "herdr", id: "w1:p8" });
    d.store.setRole("hourly-loop", { runtime: "herdr", id: "w1:p9" });
    const { out } = await captureIo(async () => {
      await up(d, "/w");
      return 0;
    });
    expect(w.calls.filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "split")).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(root, "roles.json"), "utf8"))).toEqual({ lead: "w1:p2", duty: "w1:p3" });
    // Only the supervisor beats in this fixture: the missing watchdog is exactly what the ensure call must start.
    expect(w.superviseCalls).toEqual([{ startMissing: true, hasLog: true }]);
    expect(out).toStartWith("UP loops are supervised; duty=w1:p3 (duty-loop=supervised(restarting))\n");
    expect(out).toContain("ensure-up=off");
    expect(out).toContain("units=panes");
  });

  test("supervisors.panes=false prints the headless unit mode", async () => {
    const w = new World();
    const d = w.deps();
    writeFileSync(join(d.store.root, "config.json"), JSON.stringify({ supervisors: { panes: false } }));
    const { out } = await captureIo(async () => {
      await up(d, "/w");
      return 0;
    });
    expect(out).toContain("units=headless");
    expect(out).not.toContain("units=panes");
  });
});

describe("dori up: healing a dead watchdog", () => {
  test("lead alive and watchdog dead: up starts the watchdog and keeps the lead", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle");
    const d = w.deps();
    const root = d.store.root;
    mkdirSync(stateDir(root), { recursive: true });
    const at = Date.now();
    const startedAt = processStartTimeMs(process.ppid) ?? at;
    beat(root, "supervisor-heartbeat");
    writeSupervisorRecord(root, { name: "supervisor", pid: process.ppid, startedAt, units: [], at });
    writeSupervisorRecord(root, { name: "watchdog", pid: 999_999, startedAt, units: [], at });
    d.store.setRole("lead", href("w1:p1"));
    const spawned: string[] = [];
    const slept: number[] = [];
    const real = realSupervise(
      d,
      (pid) => pid === process.ppid,
      spawned,
      slept,
      () => beat(root, "gateway-watchdog-heartbeat"),
    );
    const { out } = await captureIo(async () => {
      await up(real, "/w");
      return 0;
    });
    // The live supervisor record is skipped; the dead watchdog record is the one start.
    expect(spawned.map((entry) => entry.replaceAll("\\", "/").split("/").at(-1))).toEqual(["watchdog.ts"]);
    expect(out).toStartWith("UP lead alive; ensuring units only (lead=w1:p1) units=panes");
    // r3: the supervised path still opens exactly one duty agent; only the loops stay supervised.
    expect(w.calls.filter((c) => c.cmd === "herdr" && (c.argv[1] === "create" || c.argv[1] === "split"))).toHaveLength(
      1,
    );
    expect(w.calls.filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "run")).toHaveLength(1);
    expect(d.store.roles()).toEqual({ lead: href("w1:p1"), duty: href("w1:p2") });
  });

  test("lead alive and both supervisors alive: no start and no wait", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle");
    const d = w.deps();
    const root = d.store.root;
    mkdirSync(stateDir(root), { recursive: true });
    const at = Date.now();
    const startedAt = processStartTimeMs(process.ppid) ?? at;
    beat(root, "supervisor-heartbeat");
    beat(root, "gateway-watchdog-heartbeat");
    writeSupervisorRecord(root, { name: "supervisor", pid: process.ppid, startedAt, units: [], at });
    writeSupervisorRecord(root, { name: "watchdog", pid: process.pid, startedAt, units: [], at });
    d.store.setRole("lead", href("w1:p1"));
    const spawned: string[] = [];
    const slept: number[] = [];
    let ensureCalls = 0;
    const real: Deps = {
      ...d,
      supervise: (home, opts) =>
        superviseHome(home, {
          startMissing: opts?.startMissing ?? false,
          ...(opts?.log === undefined ? {} : { log: opts.log }),
          alive: (pid) => pid === process.pid || pid === process.ppid,
          ensure: async () => {
            ensureCalls += 1;
            return [];
          },
          spawn: (entry) => {
            spawned.push(entry);
            return 1;
          },
          sleep: async (ms) => {
            slept.push(ms);
          },
          wait: async () => ({ alive: false }),
        }),
    };
    const { out } = await captureIo(async () => {
      await up(real, "/w");
      return 0;
    });
    // A healthy pair must not reach ensureSupervisors at all, so nothing is spawned and nothing is waited on.
    expect(ensureCalls).toBe(0);
    expect(spawned).toEqual([]);
    expect(slept).toEqual([]);
    expect(out).toStartWith("UP lead alive; ensuring units only (lead=w1:p1) units=panes");
  });

  test("lead dead with a live supervisor: a new lead opens, no second duty, and the dead watchdog starts", async () => {
    const w = new World();
    const d = w.deps();
    const root = d.store.root;
    mkdirSync(stateDir(root), { recursive: true });
    const at = Date.now();
    const startedAt = processStartTimeMs(process.ppid) ?? at;
    beat(root, "supervisor-heartbeat");
    writeSupervisorRecord(root, { name: "supervisor", pid: process.ppid, startedAt, units: [], at });
    writeSupervisorRecord(root, { name: "watchdog", pid: 999_999, startedAt, units: [], at });
    d.store.setRole("lead", href("w1:p9")); // the pane is not in the runtime: a proven dead lead
    const spawned: string[] = [];
    const slept: number[] = [];
    const real = realSupervise(
      d,
      (pid) => pid === process.ppid,
      spawned,
      slept,
      () => beat(root, "gateway-watchdog-heartbeat"),
    );
    const { out } = await captureIo(async () => {
      await up(real, "/w");
      return 0;
    });
    expect(d.store.roles()).toEqual({ lead: href("w1:p2"), duty: href("w1:p3") });
    expect(spawned.map((entry) => entry.replaceAll("\\", "/").split("/").at(-1))).toEqual(["watchdog.ts"]);
    expect(out).toContain("UP runtime=herdr lead=w1:p2 duty=w1:p3 duty-loop=supervised(restarting) loops=supervised");
  });

  test("a live supervisor with a running duty unit: dori up opens the lead and one duty agent beside it", async () => {
    const w = new World();
    const d = w.deps();
    const root = d.store.root;
    mkdirSync(stateDir(root), { recursive: true });
    const at = Date.now();
    const startedAt = processStartTimeMs(process.ppid) ?? at;
    beat(root, "supervisor-heartbeat");
    beat(root, "gateway-watchdog-heartbeat");
    writeSupervisorRecord(root, {
      name: "supervisor",
      pid: process.ppid,
      startedAt,
      units: [{ name: "duty", pid: process.ppid, at, startedAt }],
      at,
    });
    const { out } = await captureIo(async () => {
      await up(d, "/w");
      return 0;
    });
    const runs = w.calls
      .filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "run")
      .map((c) => String(c.argv.at(-1)));
    expect(runs.filter((command) => command.includes("duty.md"))).toHaveLength(1);
    expect(runs.some((command) => command.includes("duty --interval"))).toBe(false);
    expect(d.store.roles()).toEqual({ lead: href("w1:p2"), duty: href("w1:p3") });
    expect(out).toContain(`duty=${href("w1:p3").id} duty-loop=supervised(pid=${process.ppid})`);
  });
});
