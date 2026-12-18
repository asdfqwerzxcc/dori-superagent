import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import { cleanupReviewSandbox } from "../src/review-sandbox.ts";
import { registerLiveSandbox } from "../src/review-sandbox-live.ts";
import { writeRunJob } from "../src/review-run.ts";
import type { Lane } from "../src/store-types.ts";
import { href } from "./fake.ts";
import { terminal } from "./fake-hc.ts";
import { NOW, OLD, ghostWorld, node } from "./ghost-world.ts";

const HOUR = 3_600_000;

const laneRecord = (d: ReturnType<typeof ghostWorld>["d"], key: string, ref: string): void => {
  const lane: Lane = {
    key,
    sessionRef: { runtime: "hc", id: ref },
    paneId: ref,
    tabId: "",
    brief: "",
    cwd: "/w",
    worktree: "/w",
    status: "ready",
    createdAt: 1,
    lastActivityAt: 1,
    nudges: 0,
    log: [],
  };
  d.store.saveLane(lane, { revive: true });
};

describe("duty periodic sweep", () => {
  test("hourly pass reaps a ghost, removes orphan and unrecorded sandboxes, keeps live refs, and does not rerun within the hour", async () => {
    const { w, d, killed } = ghostWorld();
    w.clock = NOW;
    const root = d.store.root;
    const sandboxRoot = join(root, "review-sandbox");
    mkdirSync(sandboxRoot, { recursive: true });

    const liveShells = [
      { pid: 6001, id: "t2z", role: "lead" as const },
      { pid: 6002, id: "t30", role: "duty" as const },
      { pid: 6003, id: "t33", role: undefined },
      { pid: 6004, id: "t2d", role: undefined },
    ];
    for (const shell of liveShells)
      w.hc.terminals.set(
        shell.id,
        terminal({ pid: shell.pid, created_ms: NOW - 60_000, status: { state: "idle", app: "omo" } }),
      );
    w.hc.terminals.set("t1", terminal({ state: "finished", pid: 5001, created_ms: OLD, reason: "killed" }));
    d.store.setRole("lead", { runtime: "hc", id: "t2z" });
    d.store.setRole("duty", { runtime: "hc", id: "t30" });
    laneRecord(d, "open-lane", "t33");

    const shells = [5001];
    const tree = async () => [
      node(5000, "hc.exe"),
      ...shells.filter((pid) => !killed.includes(pid)).map((pid) => node(pid, "powershell.exe", 5000)),
      ...liveShells.map((shell) => node(shell.pid, "powershell.exe", 5000)),
    ];
    w.ghost = {
      tree,
      startedAt: (pid) =>
        pid === 5000 || pid === 5001 || pid === 5005
          ? OLD
          : liveShells.some((shell) => shell.pid === pid)
            ? NOW - 60_000
            : null,
      alive: (pid) => !killed.includes(pid),
      kill: (pid) => {
        killed.push(pid);
        return true;
      },
    };

    const recorded = join(sandboxRoot, "recorded-orphan");
    mkdirSync(recorded, { recursive: true });
    cleanupReviewSandbox(root, recorded, "job-old", {
      maxAttempts: 1,
      retryDelayMs: 0,
      wait: () => {},
      remove: () => {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      },
    });
    const unrecorded = join(sandboxRoot, "owner__repo_1-dead");
    mkdirSync(unrecorded, { recursive: true });
    const liveSandbox = join(sandboxRoot, "owner__repo_2-live");
    mkdirSync(liveSandbox, { recursive: true });
    registerLiveSandbox(root, liveSandbox);
    const activeSandbox = join(sandboxRoot, "owner__repo_3-active");
    mkdirSync(activeSandbox, { recursive: true });
    writeRunJob(root, {
      job: "job-live",
      pr: "owner/repo#3",
      state: "running",
      startedAt: NOW,
      log: join(root, "state", "reviews", "job-live.log"),
    });

    const first = await dutyTick(d);
    expect(killed).toEqual([5001]);
    expect(first).toContainEqual({
      action: "duty-sweep",
      detail: expect.stringContaining("reaped=1"),
    });
    expect(first).toContainEqual({
      action: "duty-sweep",
      detail: expect.stringContaining("orphans_removed=1"),
    });
    expect(first).toContainEqual({
      action: "duty-sweep",
      detail: expect.stringContaining("unrecorded_removed=1"),
    });
    expect(existsSync(recorded)).toBe(false);
    expect(existsSync(unrecorded)).toBe(false);
    expect(existsSync(liveSandbox)).toBe(true);
    expect(existsSync(activeSandbox)).toBe(true);
    for (const shell of liveShells) expect(w.hc.terminals.get(shell.id)?.state).toBe("live");
    expect(d.store.roles().lead).toEqual({ runtime: "hc", id: "t2z" });
    expect(d.store.roles().duty).toEqual({ runtime: "hc", id: "t30" });
    expect(d.store.lane("open-lane")?.status).toBe("ready");

    w.hc.terminals.set("t2", terminal({ state: "finished", pid: 5005, created_ms: OLD, reason: "killed" }));
    shells.push(5005);
    const later = join(sandboxRoot, "owner__repo_4-later");
    mkdirSync(later, { recursive: true });
    const second = await dutyTick(d);
    expect(killed).toEqual([5001]);
    expect(second.some((e) => e.action === "duty-sweep")).toBe(false);
    expect(existsSync(later)).toBe(true);

    w.clock += HOUR;
    const third = await dutyTick(d);
    expect(killed).toEqual([5001, 5005]);
    expect(third).toContainEqual({
      action: "duty-sweep",
      detail: expect.stringContaining("reaped=1"),
    });
    expect(existsSync(later)).toBe(false);
    expect(w.hc.terminals.get("t2z")?.state).toBe("live");
    expect(w.hc.terminals.get("t30")?.state).toBe("live");
    expect(w.hc.terminals.get("t33")?.state).toBe("live");
    expect(w.hc.terminals.get("t2d")?.state).toBe("live");
  });

  test("a failing ghost sweep does not block the rest of the duty pass or the sandbox sweep", async () => {
    const { w, d } = ghostWorld();
    w.clock = NOW;
    w.ghost = {
      tree: async () => {
        throw new Error("process table exploded");
      },
      startedAt: () => null,
      alive: () => true,
      kill: () => {
        throw new Error("must not kill");
      },
    };
    w.addPane("w1:p1", "idle");
    d.store.setRole("lead", href("w1:p1"));
    d.store.enqueue(href("w1:p1"), { at: w.clock, from: "cli", text: "hello" });

    const leftover = join(d.store.root, "review-sandbox", "owner__repo_1-dead");
    mkdirSync(leftover, { recursive: true });

    const events = await dutyTick(d);
    expect(events).toContainEqual({ pane: "w1:p1", action: "flushed" });
    expect(events.filter((e) => e.action === "duty-sweep")).toHaveLength(1);
    expect(events).toContainEqual({
      action: "duty-sweep",
      detail: expect.stringContaining("ghosts_error="),
    });
    expect(events).toContainEqual({
      action: "duty-sweep",
      detail: expect.stringContaining("process table exploded"),
    });
    expect(existsSync(leftover)).toBe(false);
    expect(w.panes.get("w1:p1")?.received).toEqual(["hello"]);
  });
});
