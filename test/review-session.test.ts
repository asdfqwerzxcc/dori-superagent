import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { ready, startLane } from "../src/lanes.ts";
import { drainReviewRuns, reviewRunLines } from "../src/review-supervise.ts";
import { readRunJob, runPath } from "../src/review-run.ts";
import { parseRef } from "../src/runtime/types.ts";
import { startLaneReview, startPrReview } from "../src/review-session.ts";
import { fakeGit, type Repo } from "./fake-git.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const base = "a".repeat(40);
const tip = "b".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";

async function laneWorld() {
  const s = setup();
  const repo: Repo = { head: base, mergeBase: base, diff };
  fakeGit(s.w, repo);
  await startLane(s.d, "fix-login", s.brief, { group: "w1" });
  await ready(s.d, "fix-login", "fixed", ["file:///fix-login"]);
  repo.head = tip;
  return { ...s, repo };
}

describe("review session", () => {
  test("--lane opens a reviewer tab in a review directory holding the prompt and the saved diff", async () => {
    const { w, d } = await laneWorld();
    const out = await captureIo(() => main(["review", "--lane", "fix-login"], d));
    expect(out.code).toBe(0);
    expect(out.out).toStartWith("REVIEW_STARTED lane fix-login job=");
    const created = w.calls.find((c) => c.cmd === "herdr" && c.argv[0] === "tab" && c.argv[1] === "create");
    expect(created).toBeDefined();
    const diffPath = join(d.store.root, "lane-reviews", `lane_fix-login@${tip}.diff`);
    expect(readFileSync(diffPath, "utf8")).toBe(diff);
    const line = reviewRunLines(d, true)[0]!;
    expect(line).toContain("lane fix-login");
    expect(line).toMatch(/pane=w\d+:p\w+/);
  });

  test("the prompt is written before the pane starts and names the saved diff, not its body", async () => {
    const { w, d } = await laneWorld();
    const started = await startLaneReview(d, "fix-login", {});
    const prompt = readFileSync(started.job.prompt, "utf8");
    expect(prompt).toContain(join(d.store.root, "lane-reviews", `lane_fix-login@${tip}.diff`));
    expect(prompt).not.toContain("+export const x = 1;");
    expect(prompt).toContain("verdict.txt");
    const run = w.calls.find(
      (c) => c.cmd === "herdr" && c.argv[1] === "run" && c.argv.join(" ").includes("review brief"),
    );
    expect(run?.argv.join(" ")).toContain(started.job.prompt);
  });

  test("a second start at a live tip reports REVIEW_RUNNING and opens no second pane", async () => {
    const { w, d } = await laneWorld();
    const first = await startLaneReview(d, "fix-login", {});
    const panesBefore = [...w.panes.keys()].length;
    const again = await captureIo(() => main(["review", "--lane", "fix-login"], d));
    expect(again.out).toContain("REVIEW_RUNNING");
    expect(again.out).toContain(first.job.job);
    expect([...w.panes.keys()].length).toBe(panesBefore);
  });

  test("--restart closes the old pane and opens a new one", async () => {
    const { w, d } = await laneWorld();
    const first = await startLaneReview(d, "fix-login", {});
    const oldRef = first.job.session!;
    const again = await captureIo(() => main(["review", "--lane", "fix-login", "--restart"], d));
    expect(again.out).toStartWith("REVIEW_RESTARTED");
    expect(w.calls.some((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "close")).toBe(true);
    expect(parseRef(oldRef)).toBeDefined();
  });

  test("free memory below the floor refuses the start and writes no job", async () => {
    const { w, d } = await laneWorld();
    w.host = { load1: 0, cores: 8, memFreePct: 8, memFreeMb: 600 };
    await expect(startLaneReview(d, "fix-login", {})).rejects.toThrow("holds 0 reviewer sessions");
    expect(reviewRunLines(d, true)).toEqual([]);
  });

  test("a second review while one runs is refused: reviews are serial", async () => {
    const { w, d } = await laneWorld();
    await startLaneReview(d, "fix-login", {});
    w.gh = (argv) =>
      argv[1] === "view"
        ? { code: 0, stdout: JSON.stringify({ headRefOid: tip, title: "t" }) }
        : { code: 1, stdout: "" };
    await expect(startPrReview(d, "o/r#7", {})).rejects.toThrow("reviews run one at a time");
  });

  test("a lane with no commits since its base refuses before anything is written", async () => {
    const { w, d, brief } = setup();
    fakeGit(w, { head: base, mergeBase: base, diff });
    await startLane(d, "empty", brief, { group: "w1" });
    await expect(startLaneReview(d, "empty", {})).rejects.toThrow("no commits since");
    expect(reviewRunLines(d, true)).toEqual([]);
  });

  test("a PR review writes pr.diff and pr.md and starts the pane in the review directory", async () => {
    const { w, d } = setup();
    w.gh = (argv) => {
      if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: tip, title: "T", body: "B" }) };
      if (argv[1] === "diff") return { code: 0, stdout: diff };
      return { code: 1, stdout: "" };
    };
    const started = await startPrReview(d, "o/r#7", {});
    const dir = started.job.dir;
    expect(readFileSync(join(dir, "pr.diff"), "utf8")).toBe(diff);
    expect(readFileSync(join(dir, "pr.md"), "utf8")).toContain("B");
    const prompt = readFileSync(started.job.prompt, "utf8");
    expect(prompt).toContain(join(dir, "pr.diff"));
    const create = w.calls.find((c) => c.cmd === "herdr" && c.argv[0] === "tab" && c.argv[1] === "create");
    expect(create?.argv).toContain(`--cwd`);
    expect(existsSync(join(dir, "prompt.md"))).toBe(true);
  });
  test("a restart supersedes the old job without failing it, so duty retries nothing", async () => {
    const { w, d, lead } = await laneWorld();
    const first = await startLaneReview(d, "fix-login", {});
    await startLaneReview(d, "fix-login", { restart: true });
    const old = readRunJob(runPath(d.store.root, first.job.job));
    expect(old).toMatchObject({ state: "failed", superseded: true, error: "superseded by --restart" });
    expect(old?.stop).toBeUndefined();
    expect(old?.closedAt).toBeDefined();
    expect(w.calls.some((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "close")).toBe(true);
    await drainReviewRuns(d);
    const settled = readRunJob(runPath(d.store.root, first.job.job));
    expect(settled?.retryJob).toBeUndefined();
    expect(lead.received.filter((m) => m.startsWith("[REVIEW lane fix-login] failed"))).toEqual([]);
  });
  test("a lane that moved to a new tip supersedes the old review instead of reporting or retrying it", async () => {
    const { w, d, repo, lead } = await laneWorld();
    const first = await startLaneReview(d, "fix-login", {});
    repo.head = "c".repeat(40);
    const next = await startLaneReview(d, "fix-login", {});
    expect(next.existing).toBe(false);
    expect(next.job.sha).toBe("c".repeat(40));
    const old = readRunJob(runPath(d.store.root, first.job.job));
    expect(old).toMatchObject({ state: "failed", superseded: true, error: "the lane moved to a new tip" });
    expect(w.calls.some((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "close")).toBe(true);
    await drainReviewRuns(d);
    expect(readRunJob(runPath(d.store.root, first.job.job))?.retryJob).toBeUndefined();
    expect(lead.received.filter((m) => m.startsWith("[REVIEW lane fix-login] failed"))).toEqual([]);
  });
});
