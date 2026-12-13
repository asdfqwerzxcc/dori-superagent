import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import type { Deps } from "../src/harness.ts";
import type { Exec } from "../src/runtime/exec.ts";
import { HcRuntime } from "../src/runtime/hc/index.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import type { Lane } from "../src/store-types.ts";
import { NOW, OLD, ghostWorld, node } from "./ghost-world.ts";
import { terminal } from "./fake-hc.ts";

const capture = async (run: () => Promise<number>): Promise<{ code: number; lines: string[] }> => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    return { code: await run(), lines };
  } finally {
    console.log = log;
  }
};

const laneRecord = (d: Deps, key: string, ref: string, status: Lane["status"] = "ready"): void => {
  d.store.saveLane(
    {
      key,
      sessionRef: { runtime: "hc", id: ref },
      paneId: ref,
      tabId: "",
      brief: "",
      cwd: "/w",
      worktree: "/w",
      status,
      createdAt: 1,
      lastActivityAt: 1,
      nudges: 0,
      log: [],
    },
    { revive: true },
  );
};

describe("ghost shells: dori sweep", () => {
  test("without --reap-ghosts the plan is printed and nothing is killed", async () => {
    const { w, d, killed } = ghostWorld();
    const { code, lines } = await capture(() => main(["sweep"], d));
    expect(code).toBe(0);
    expect(lines).toContainEqual(expect.stringContaining("GHOST WOULD REAP pid=5001 core=5000"));
    expect(lines.some((line) => line.startsWith("GHOST_SHELLS shells=1 ghosts=1 reaped=0 kept=0"))).toBe(true);
    expect(killed).toEqual([]);
    expect(w.hc.terminals.size).toBe(0);
  });

  test("--reap-ghosts ends the ghost and reports it, and a live terminal stays live", async () => {
    const { w, d, killed } = ghostWorld();
    w.hc.terminals.set("t1", terminal({ state: "finished", pid: 5001, created_ms: OLD, reason: "killed" }));
    w.hc.terminals.set("t34", terminal({ pid: 777, created_ms: NOW - 1_000 }));
    w.ghost = {
      ...w.ghost,
      tree: async () => [node(5000, "hc.exe"), node(5001, "powershell.exe", 5000), node(777, "powershell.exe", 5000)],
      startedAt: (pid) => ({ 5000: OLD, 5001: OLD, 777: NOW - 1_000 })[pid] ?? null,
      kill: (pid) => {
        killed.push(pid);
        const t = ["t1", "t34"].map((id) => w.hc.terminals.get(id)).find((x) => x?.pid === pid);
        if (t !== undefined) t.state = "finished";
        return true;
      },
    };
    const { code, lines } = await capture(() => main(["sweep", "--reap-ghosts"], d));
    expect(code).toBe(0);
    expect(killed).toEqual([5001]);
    expect(lines).toContainEqual(
      expect.stringContaining("GHOST REAPED pid=5001 core=5000 (finished terminal t1 (killed))"),
    );
    expect(w.hc.terminals.get("t34")?.state).toBe("live");
    expect(lines.some((line) => line.startsWith("GHOST_SHELLS shells=2 ghosts=1 reaped=1 kept=1"))).toBe(true);
  });

  test("a reference that was live before and is gone after the reap is reported lost and exits 1", async () => {
    const { w, d } = ghostWorld();
    w.hc.terminals.set("t30", terminal({ pid: 777, created_ms: NOW - 1_000 }));
    d.store.setRole("duty", { runtime: "hc", id: "t30" });
    const dead = new Set<number>();
    w.ghost = {
      ...w.ghost,
      tree: async () => [node(5000, "hc.exe"), node(5001, "powershell.exe", 5000), node(777, "powershell.exe", 5000)],
      startedAt: (pid) => ({ 5000: OLD, 5001: OLD, 777: NOW - 1_000 })[pid] ?? null,
      alive: (pid) => !dead.has(pid),
      kill: (pid) => {
        dead.add(pid);
        w.hc.terminals.delete("t30");
        return true;
      },
    };
    const { code, lines } = await capture(() => main(["sweep", "--reap-ghosts"], d));
    expect(code).toBe(1);
    expect(lines).toContainEqual("GHOST LOST t30");
  });

  test("a reap whose terminal list cannot be re-read fails every protected reference", async () => {
    const { w, d } = ghostWorld();
    w.hc.terminals.set("t30", terminal({ pid: 777, created_ms: NOW - 1_000 }));
    d.store.setRole("duty", { runtime: "hc", id: "t30" });
    let all = 0;
    const base = d as Deps;
    const flaky: Exec = async (cmd, argv, opts) => {
      if (cmd === "hc" && argv.includes("--all") && ++all === 2) throw new Error("hc: connection lost");
      return w.exec(cmd, argv, opts);
    };
    const swapped: Deps = { ...base, exec: flaky, runtimes: new Runtimes("hc", () => new HcRuntime(flaky)) };
    const { code, lines } = await capture(() => main(["sweep", "--reap-ghosts"], swapped));
    expect(code).toBe(1);
    expect(lines).toContainEqual("GHOST LOST t30");
    expect(lines.some((line) => line.includes("could not re-read terminals after the reap"))).toBe(true);
  });

  test("a configured lane that was never enumerated fails the sweep even without a reap", async () => {
    const { d } = ghostWorld();
    laneRecord(d, "open-lane", "t404");
    const { code, lines } = await capture(() => main(["sweep"], d));
    expect(code).toBe(1);
    expect(lines).toContainEqual("GHOST LOST t404");
  });
});
