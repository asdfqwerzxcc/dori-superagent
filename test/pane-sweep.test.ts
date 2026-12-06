import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import type { Deps } from "../src/harness.ts";
import { summary, loopTick } from "../src/loop.ts";
import { sweepFinishedPanes } from "../src/pane-sweep.ts";
import { writeRunJob } from "../src/review-run.ts";
import type { AgentStatus } from "../src/runtime/types.ts";
import type { Lane } from "../src/store-types.ts";
import { World, href } from "./fake.ts";
import { setup as loopSetup } from "./loop-setup.ts";

const SHA = "a".repeat(40);

function fixture() {
  const w = new World();
  const d = w.deps();
  const root = join(d.store.root, "worktrees");
  const lane = (
    key: string,
    status: Lane["status"],
    paneId: string,
    agent: AgentStatus = "idle",
    worktree = join(root, key),
  ) => {
    mkdirSync(worktree, { recursive: true });
    d.store.saveLane(
      {
        key,
        sessionRef: href(paneId),
        paneId,
        tabId: "",
        brief: join(d.store.root, "briefs", `${key}.md`),
        cwd: d.store.root,
        worktree,
        status,
        createdAt: 1,
        lastActivityAt: 1,
        nudges: 0,
        log: [],
      },
      { revive: true },
    );
    const pane = w.addPane(paneId, agent);
    pane.cwd = worktree;
    return pane;
  };
  const review = (name: string, paneId: string, agent: AgentStatus = "idle") => {
    const worktree = join(root, name);
    mkdirSync(worktree, { recursive: true });
    const pane = w.addPane(paneId, agent);
    pane.cwd = worktree;
    return worktree;
  };
  const queue = (name: string) => {
    writeRunJob(d.store.root, {
      job: `${name}-job`,
      lane: name,
      sha: SHA,
      state: "reviewing",
      startedAt: 1,
      dir: join(d.store.root, "state", "reviews", `${name}-job`),
      prompt: join(d.store.root, "state", "reviews", `${name}-job`, "prompt.md"),
      session: "herdr:w1:p9",
    });
  };
  return { w, d, root, lane, review, queue };
}

const outcomes = (result: Awaited<ReturnType<typeof sweepFinishedPanes>>) =>
  result.entries.map((e) => `${e.pane}:${e.outcome}`);

describe("sweep", () => {
  test("an idle pane in a closed lane's worktree is closed", async () => {
    const { w, d, lane } = fixture();
    lane("finished", "done", "w1:p5");
    const result = await sweepFinishedPanes(d);
    expect(outcomes(result)).toEqual(["w1:p5:closed"]);
    expect(result.closed).toBe(1);
    expect(result.entries[0]?.why).toBe("lane done");
    expect(w.panes.has("w1:p5")).toBe(false);
  });

  test("an idle pane in an open lane's worktree is kept", async () => {
    const { w, d, lane } = fixture();
    lane("ready-lane", "ready", "w1:p5");
    const result = await sweepFinishedPanes(d);
    expect(result.entries).toEqual([]);
    expect(result.kept).toEqual([{ pane: "w1:p5", why: "lane ready" }]);
    expect(w.panes.has("w1:p5")).toBe(true);
  });

  test("a working agent is kept even when its lane is closed", async () => {
    const { w, d, lane } = fixture();
    lane("finished", "done", "w1:p5", "working");
    const result = await sweepFinishedPanes(d);
    expect(result.entries).toEqual([]);
    expect(result.kept).toEqual([{ pane: "w1:p5", why: "agent working" }]);
    expect(w.panes.has("w1:p5")).toBe(true);
  });

  test("the lead and duty panes are kept even in a closed lane's worktree", async () => {
    const { w, d, lane } = fixture();
    lane("lead-lane", "done", "w1:p1");
    lane("duty-lane", "dropped", "w1:p2");
    d.store.setRole("lead", href("w1:p1"));
    d.store.setRole("duty", href("w1:p2"));
    const result = await sweepFinishedPanes(d);
    expect(result.entries).toEqual([]);
    expect(result.kept.map((k) => k.why)).toEqual(["lead, duty or own pane", "lead, duty or own pane"]);
    expect(w.panes.has("w1:p1")).toBe(true);
    expect(w.panes.has("w1:p2")).toBe(true);
  });

  test("a review worktree is closed only when no running review names it", async () => {
    const { w, d, review, queue } = fixture();
    review("review-30c", "w1:p6");
    review("review-29", "w1:p7");
    queue("review-30c");
    const result = await sweepFinishedPanes(d);
    expect(outcomes(result)).toEqual(["w1:p7:closed"]);
    expect(result.entries[0]?.why).toBe("review worktree, no queued review");
    expect(result.kept).toContainEqual({ pane: "w1:p6", why: "queued review" });
    expect(w.panes.has("w1:p6")).toBe(true);
    expect(w.panes.has("w1:p7")).toBe(false);
  });

  test("a dry run prints the plan with WOULD CLOSE and closes nothing", async () => {
    const { w, d, lane } = fixture();
    lane("finished", "done", "w1:p5");
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      expect(await main(["sweep", "--dry-run"], d)).toBe(0);
    } finally {
      console.log = log;
    }
    expect(lines).toContainEqual(expect.stringContaining("WOULD CLOSE w1:p5 finished (lane done)"));
    expect(lines.some((line) => line.startsWith("SWEEP candidates=1 closed=0"))).toBe(true);
    expect(w.panes.has("w1:p5")).toBe(true);
  });

  test("a pane that started working between the list and the close is skipped", async () => {
    const { w, d, lane } = fixture();
    const pane = lane("finished", "done", "w1:p5");
    w.getHook.set("w1:p5", () => {
      pane.status = "working";
    });
    const result = await sweepFinishedPanes(d);
    expect(outcomes(result)).toEqual(["w1:p5:skipped"]);
    expect(result.entries[0]?.detail).toBe("agent working");
    expect(w.panes.has("w1:p5")).toBe(true);
  });
});

describe("sweep inside the hourly loop", () => {
  test("a memory hold closes at most three finished panes and logs the count", async () => {
    const { w, d, add } = loopSetup();
    const root = join(d.store.root, "worktrees");
    const ids = [1, 2, 3, 4].map((n) => `w1:p9${n}`);
    [1, 2, 3, 4].forEach((n) => {
      const key = `dropped-${n}`;
      const worktree = join(root, key);
      mkdirSync(worktree, { recursive: true });
      d.store.saveLane(
        {
          key,
          sessionRef: href(ids[n - 1]!),
          paneId: ids[n - 1]!,
          tabId: "",
          brief: join(d.store.root, "briefs", `${key}.md`),
          cwd: d.store.root,
          worktree,
          status: "dropped",
          createdAt: 1,
          lastActivityAt: 1,
          nudges: 0,
          log: [],
        },
        { revive: true },
      );
      const pane = w.addPane(ids[n - 1]!, "idle");
      pane.cwd = worktree;
    });
    add("next");
    const low = { load1: 0, cores: 8, memFreePct: 8, memFreeMb: 600 };
    const high = { load1: 0, cores: 8, memFreePct: 25, memFreeMb: 2000 };
    const anyLeft = (): boolean => ids.some((id) => w.panes.has(id));
    const recovered: Deps = { ...d, host: () => (anyLeft() ? low : high) };

    const run = await loopTick(recovered, { force: true });
    expect(ids.filter((id) => w.panes.has(id))).toHaveLength(1);
    expect(run.reclaimed?.join("\n")).toContain("closed 3 finished pane(s)");
    expect(
      summary(run)
        .split("\n")
        .some((line) => line.startsWith("reclaimed: closed 3 finished pane(s)")),
    ).toBe(true);
  });
});
