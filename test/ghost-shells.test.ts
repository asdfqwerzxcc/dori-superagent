import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { NOW, OLD, ghostWorld, node } from "./ghost-world.ts";
import { terminal } from "./fake-hc.ts";

describe("ghost shells: dori sweep", () => {
  test("without --reap-ghosts the plan is printed and nothing is killed", async () => {
    const { w, d, killed } = ghostWorld();
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      expect(await main(["sweep"], d)).toBe(0);
    } finally {
      console.log = log;
    }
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
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      expect(await main(["sweep", "--reap-ghosts"], d)).toBe(0);
    } finally {
      console.log = log;
    }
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
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    let code = 0;
    try {
      code = await main(["sweep", "--reap-ghosts"], d);
    } finally {
      console.log = log;
    }
    expect(code).toBe(1);
    expect(lines).toContainEqual("GHOST LOST t30");
  });
});
