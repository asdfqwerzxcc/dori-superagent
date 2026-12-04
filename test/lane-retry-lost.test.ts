import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { done, startLane } from "../src/lanes.ts";
import { laneHistory } from "../src/lane-retire.ts";
import { Refusal } from "../src/refusal.ts";
import { setup } from "./harness-setup.ts";
import { laneWorld, tip, wtPath } from "./lane-worktree-setup.ts";

const lose = (d: ReturnType<typeof setup>["d"], key: string) => {
  const lane = d.store.lane(key)!;
  lane.status = "lost";
  lane.log.push({ at: d.now(), kind: "lost", text: "pane disappeared without READY" });
  d.store.saveLane(lane);
  return lane;
};

const openLanes = (d: ReturnType<typeof setup>["d"]): string[] =>
  d.store
    .lanes()
    .filter((l) => l.status === "working" || l.status === "waiting" || l.status === "ready")
    .map((l) => l.key);

/** The shared fake answers /repo for every checkout; a worktree reports itself, and its branch, as real git does. */
const worktreeGit = (
  w: ReturnType<typeof laneWorld>["w"],
  d: ReturnType<typeof setup>["d"],
  key: string,
  branch: string,
) => {
  const inner = w.git;
  const wt = wtPath(d, key);
  const atWt = (cwd: string | undefined): boolean =>
    cwd !== undefined && cwd.replaceAll("\\", "/").toLowerCase() === wt.replaceAll("\\", "/").toLowerCase();
  w.git = (argv, stdin) => {
    const cwd = argv[0] === "-C" ? argv[1] : undefined;
    const args = argv[0] === "-C" ? argv.slice(2) : argv;
    if (atWt(cwd) && args[0] === "rev-parse" && args.includes("--show-toplevel"))
      return { code: 0, stdout: `${wt}\n`, stderr: "" };
    if (atWt(cwd) && args[0] === "rev-parse" && args.includes("--abbrev-ref"))
      return { code: 0, stdout: `${branch}\n`, stderr: "" };
    return inner(argv, stdin);
  };
};

describe("a lost lane retried under its key", () => {
  test("starts, leaves exactly one open lane, keeps the lost record readable, and reuses the kept worktree", async () => {
    const { w, d, brief } = laneWorld({ worktreeHead: tip });
    const first = await startLane(d, "retried", brief, { group: "w1" });
    mkdirSync(wtPath(d, "retried"), { recursive: true });
    worktreeGit(w, d, "retried", "lane/retried");
    w.panes.delete(first.paneId);
    const lost = lose(d, "retried");
    const gitsBefore = w.calls.length;

    const again = await startLane(d, "retried", brief, { group: "w1" });
    expect(again.status).toBe("working");
    expect(again.paneId).not.toBe(first.paneId);
    expect(openLanes(d)).toEqual(["retried"]);
    // The kept tree is handed over, not recreated: no second `worktree add` for the same key.
    const created = w.calls
      .slice(gitsBefore)
      .filter((c) => c.cmd === "git" && c.argv.join(" ").includes("worktree add"));
    expect(created).toEqual([]);
    expect(again.worktree).toBe(wtPath(d, "retried"));
    expect(again.baseSha).toBe(lost.baseSha);
    expect(again.tipSha).toBe(tip);

    const history = laneHistory(d, "retried");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      key: "retried",
      status: "lost",
      paneId: first.paneId,
      createdAt: lost.createdAt,
    });
    expect(history[0]!.log.some((e) => e.kind === "lost")).toBe(true);
    expect(again.log[0]!.text).toContain(`retried lost lane; history `);
    expect(again.log[0]!.text).toContain(`${history[0]!.key}@${history[0]!.createdAt}.json`);
  });

  test("a lost lane with no kept worktree starts under a fresh pane and leaves one open lane", async () => {
    const { w, d, brief } = setup();
    const first = await startLane(d, "plain-lost", brief, { group: "w1" });
    w.panes.delete(first.paneId);
    lose(d, "plain-lost");

    const again = await startLane(d, "plain-lost", brief, { group: "w1" });
    expect(again.paneId).not.toBe(first.paneId);
    expect(openLanes(d)).toEqual(["plain-lost"]);
    expect(laneHistory(d, "plain-lost")).toHaveLength(1);
    expect(await done(d, "plain-lost", { drop: "after retry" })).toBe("dropped: after retry");
    expect(d.store.lane("plain-lost")!.status).toBe("dropped");
  });

  test("a lost lane whose pane came back is closed before the record is replaced", async () => {
    const { w, d, brief } = setup();
    const first = await startLane(d, "alive", brief, { group: "w1" });
    const lane = lose(d, "alive");
    // The pane is alive again: the probe reports it, so a retry must close it first.
    w.panes.set(first.paneId, { status: "idle", received: [], ran: [], cwd: lane.cwd });

    const again = await startLane(d, "alive", brief, { group: "w1" });
    expect(w.panes.has(first.paneId)).toBe(false);
    const calls = w.calls.map((c) => c.argv.join(" "));
    const closeAt = calls.indexOf(`pane close ${first.paneId}`);
    const openAt = w.calls.findLastIndex(
      (c) => c.cmd === "herdr" && c.argv[0] === "tab" && c.argv[1] === "create" && c.argv.includes("alive"),
    );
    expect(closeAt).toBeGreaterThanOrEqual(0);
    expect(closeAt).toBeLessThan(openAt);
    expect(again.status).toBe("working");
    expect(openLanes(d)).toEqual(["alive"]);
    expect(laneHistory(d, "alive")).toHaveLength(1);
  });

  test("a living pane that now runs elsewhere is not closed, and the retry starts nothing", async () => {
    const { w, d, brief } = setup();
    const first = await startLane(d, "moved-pane", brief, { group: "w1" });
    lose(d, "moved-pane");
    w.panes.get(first.paneId)!.cwd = join(d.store.root, "somewhere-else");

    await expect(startLane(d, "moved-pane", brief, { group: "w1" })).rejects.toThrow(
      "it is not this lane's session, so it was not closed",
    );
    expect(w.panes.has(first.paneId)).toBe(true);
    expect(d.store.lane("moved-pane")!.status).toBe("lost");
    expect(laneHistory(d, "moved-pane")).toEqual([]);
    expect(openLanes(d)).toEqual([]);
  });

  test("a kept worktree that is no longer on lane/<key> refuses the retry and is never destroyed", async () => {
    const { w, d, brief } = laneWorld();
    const first = await startLane(d, "kept-elsewhere", brief, { group: "w1" });
    mkdirSync(wtPath(d, "kept-elsewhere"), { recursive: true });
    lose(d, "kept-elsewhere");
    worktreeGit(w, d, "kept-elsewhere", "main");

    const failure: unknown = await startLane(d, "kept-elsewhere", brief, { group: "w1" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(Refusal);
    expect((failure as Error).message).toContain("it is on main, not lane/kept-elsewhere");
    expect(d.store.lane("kept-elsewhere")!.status).toBe("lost");
    expect(w.panes.has(first.paneId)).toBe(true);
    expect(existsSync(wtPath(d, "kept-elsewhere"))).toBe(true);
    expect(w.calls.map((c) => c.argv.join(" "))).not.toContain(
      `-C /repo worktree remove ${wtPath(d, "kept-elsewhere")}`,
    );
    expect(openLanes(d)).toEqual([]);
    expect(first.paneId).toBeTruthy();
  });

  test("a dirty kept worktree is still handed over: a retry continues the lost attempt", async () => {
    const { w, d, brief } = laneWorld({ worktreeHead: tip, dirty: " M src/x.ts\n" });
    const first = await startLane(d, "dirty-kept", brief, { group: "w1" });
    mkdirSync(wtPath(d, "dirty-kept"), { recursive: true });
    worktreeGit(w, d, "dirty-kept", "lane/dirty-kept");
    w.panes.delete(first.paneId);
    lose(d, "dirty-kept");

    const again = await startLane(d, "dirty-kept", brief, { group: "w1" });
    expect(again.worktree).toBe(wtPath(d, "dirty-kept"));
    expect(d.store.lane("dirty-kept")!.status).toBe("working");
    expect(laneHistory(d, "dirty-kept")).toHaveLength(1);
  });
});
