import { describe, expect, test } from "bun:test";
import { sweepGhostShells } from "../src/ghost-shells.ts";
import type { GhostIO } from "../src/ghost-judge.ts";
import type { Deps } from "../src/harness.ts";
import { HcRuntime } from "../src/runtime/hc/index.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import { NOW, OLD, ghostWorld, node } from "./ghost-world.ts";
import { terminal } from "./fake-hc.ts";

describe("ghost shells: the reap's own guards", () => {
  test("a child that starts after the first proof is caught by the second and keeps that shell", async () => {
    const { d } = ghostWorld();
    let child = false;
    const io: Partial<GhostIO> = {
      tree: async () =>
        child
          ? [node(5000, "hc.exe"), node(5001, "powershell.exe", 5000), node(5002, "bun.exe", 5001)]
          : [node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)],
      startedAt: (pid) => ({ 5000: OLD, 5001: OLD })[pid] ?? null,
      alive: () => true,
      kill: () => {
        throw new Error("a shell with work below it must not be killed");
      },
    };
    const result = await sweepGhostShells(d, {
      io,
      beforeKill: () => {
        child = true;
      },
    });
    expect(result.entries.map((e) => `${e.pid}:${e.outcome}:${e.detail}`)).toEqual([
      "5001:skipped:work appeared under it",
    ]);
    expect(result.reaped).toBe(0);
  });

  test("a terminal that appears after the first proof is caught by the second and keeps that shell", async () => {
    const { w, d } = ghostWorld();
    const io: Partial<GhostIO> = {
      tree: async () => [node(5000, "hc.exe"), node(5001, "powershell.exe", 5000), node(6009, "powershell.exe", 5000)],
      startedAt: (pid) => ({ 5000: OLD, 5001: OLD, 6009: NOW - 1_000 })[pid] ?? null,
      alive: () => true,
      kill: () => {
        throw new Error("a shell whose core gained a live terminal must not be killed");
      },
    };
    const result = await sweepGhostShells(d, {
      io,
      beforeKill: () => {
        w.hc.terminals.set("t9", terminal({ pid: 6009, created_ms: NOW - 1_000 }));
      },
    });
    expect(result.entries.map((e) => e.detail)).toEqual(["a terminal changed while reaping"]);
    expect(result.reaped).toBe(0);
  });
  test("a pid whose start time no longer matches is skipped as unproven", async () => {
    const { d } = ghostWorld();
    const reads: Record<number, number> = { 5000: OLD, 5001: OLD };
    let ghostReads = 0;
    const io: Partial<GhostIO> = {
      tree: async () => [node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)],
      startedAt: (pid) => {
        if (pid === 5001 && ++ghostReads > 1) return OLD + 60_000;
        return reads[pid] ?? null;
      },
      alive: () => true,
      kill: () => {
        throw new Error("an unproven pid must not be killed");
      },
    };
    const result = await sweepGhostShells(d, { io });
    expect(result.entries.map((e) => e.detail)).toEqual(["identity unproven"]);
    expect(result.reaped).toBe(0);
  });

  test("an unreadable terminal list reaps nothing", async () => {
    const { w, killed } = ghostWorld();
    const base = w.deps({ runtime: "hc" });
    const d: Deps = {
      ...base,
      runtimes: new Runtimes(
        "hc",
        () =>
          new HcRuntime(async () => {
            throw new Error("hc: connection refused");
          }),
      ),
    };
    const result = await sweepGhostShells(d, { dryRun: false });
    expect(result.reaped).toBe(0);
    expect(result.notes.join(" ")).toContain("hc terminal records unreadable");
    expect(killed).toEqual([]);
  });

  test("a live terminal whose pid could not be read stops the reap", async () => {
    const { w, d, killed } = ghostWorld();
    w.hc.knobs.getError = "unavailable";
    w.hc.terminals.set("t34", terminal({ pid: 777 }));
    const result = await sweepGhostShells(d, { dryRun: false });
    expect(result.reaped).toBe(0);
    expect(result.entries).toEqual([]);
    expect(result.notes).toEqual(["a live terminal reported no pid; nothing reaped"]);
    expect(killed).toEqual([]);
  });

  test("a terminate the OS accepted but the process survived is reported as failed", async () => {
    const { w, d } = ghostWorld();
    w.ghost = {
      tree: async () => [node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)],
      startedAt: (pid) => ({ 5000: OLD, 5001: OLD })[pid] ?? null,
      alive: () => true,
      kill: () => true,
    };
    const result = await sweepGhostShells(d, {});
    expect(result.reaped).toBe(0);
    expect(result.entries.map((e) => `${e.outcome}:${e.detail}`)).toEqual(["failed:still alive after the terminate"]);
  });

  test("the lead, duty, an open lane and a reviewer shell are kept while the ghost is reaped", async () => {
    const { w, d, killed } = ghostWorld();
    const shells: Record<number, string> = { 6001: "lead", 6002: "duty", 6003: "lane", 6004: "review" };
    const terminals: Record<string, number> = { t2z: 6001, t30: 6002, t33: 6003, t2d: 6004 };
    for (const [id, pid] of Object.entries(terminals))
      w.hc.terminals.set(id, terminal({ pid, created_ms: NOW - 60_000, status: { state: "idle", app: "omo" } }));
    w.hc.terminals.set("t1h", terminal({ state: "finished", pid: 5001, created_ms: OLD, reason: "killed" }));
    d.store.setRole("lead", { runtime: "hc", id: "t2z" });
    d.store.setRole("duty", { runtime: "hc", id: "t30" });
    w.ghost = {
      ...w.ghost,
      tree: async () => [
        node(5000, "hc.exe"),
        ...Object.keys(shells).map((pid) => node(Number(pid), "powershell.exe", 5000)),
        node(5001, "powershell.exe", 5000),
      ],
      startedAt: (pid) => (pid === 5001 || pid === 5000 ? OLD : NOW - 60_000),
      kill: (pid) => {
        killed.push(pid);
        return true;
      },
    };
    const result = await sweepGhostShells(d, {});
    expect(killed).toEqual([5001]);
    expect(result.ghosts).toBe(1);
    expect(result.kept).toBe(4);
    expect(result.lost).toEqual([]);
    expect(result.entries[0]?.why).toBe("finished terminal t1h (killed)");
    expect(result.verified).toBe(Object.keys(terminals).length);
  });

  test("an open lane's missing pane is lost, a closed lane's is not", async () => {
    const { w, d } = ghostWorld();
    w.hc.terminals.set("t9", terminal({ pid: 6009, created_ms: NOW - 60_000 }));
    w.ghost = {
      ...w.ghost,
      tree: async () => [node(5000, "hc.exe")],
      startedAt: () => NOW - 60_000,
    };
    const lane = (key: string, status: "ready" | "done") =>
      d.store.saveLane(
        {
          key,
          sessionRef: { runtime: "hc", id: "t404" },
          paneId: "t404",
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
    lane("open-lane", "ready");
    lane("done-lane", "done");
    const result = await sweepGhostShells(d, { dryRun: true });
    expect(result.lost).toEqual(["t404"]);
  });
});
