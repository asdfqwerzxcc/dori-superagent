import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import type { Deps } from "../src/harness.ts";
import { ready, startLane } from "../src/lanes.ts";
import { readRunJob, runPath, writeRunJob, type ReviewRunJob } from "../src/review-run.ts";
import { startLaneReview, startPrReview } from "../src/review-session.ts";
import { drainReviewRuns } from "../src/review-supervise.ts";
import { fakeGit, type Repo } from "./fake-git.ts";
import { setup } from "./harness-setup.ts";
const base = "a".repeat(40);
const tip = "b".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";
const gh = (w: ReturnType<typeof setup>["w"]) => {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: tip, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: diff };
    return { code: 1, stdout: "" };
  };
};
async function laneReview() {
  const s = setup();
  const repo: Repo = { head: base, mergeBase: base, diff };
  fakeGit(s.w, repo);
  await startLane(s.d, "fix-login", s.brief, { group: "w1" });
  await ready(s.d, "fix-login", "fixed", ["file:///fix-login"]);
  repo.head = tip;
  const started = await startLaneReview(s.d, "fix-login", {});
  return { ...s, started, repo };
}
const row = (d: Deps, job: string): ReviewRunJob => {
  const value = readRunJob(runPath(d.store.root, job));
  if (value === undefined) throw new Error(`job ${job} missing`);
  return value;
};

const writeVerdict = (job: ReviewRunJob, verdict: "CLEAR" | "BLOCK") =>
  Bun.write(join(job.dir, "verdict.txt"), `Findings: none.\n\nVERDICT: ${verdict}\n`);

describe("review supervision: a verdict outlives its pane", () => {
  test("a dead pane records reviewer_dead with its last line and retries once", async () => {
    const { w, d, started } = await laneReview();
    w.clock += 60_000;
    await dutyTick(d);
    const seen = row(d, started.job.job);
    w.panes.delete("w1:p3");
    const events = await dutyTick(d);
    expect(events).toContainEqual({
      lane: "fix-login",
      action: "review-failed",
      detail: expect.stringContaining("reviewer_dead"),
    });
    const dead = row(d, started.job.job);
    expect(dead).toMatchObject({ state: "failed", stop: "reviewer_dead" });
    expect(dead.retryJob).toBeDefined();
    expect(seen.state).toBe("reviewing");
  });

  test("a running review is reported with its last row and age never stops it", async () => {
    const { w, d, started } = await laneReview();
    w.panes.get("w1:p3")!.screen = "reading pr.diff\nrunning bun test";
    w.clock += 10 * 60_000;
    await dutyTick(d);
    w.clock += 60_000;
    const events = await dutyTick(d);
    expect(events).toContainEqual({
      lane: "fix-login",
      action: "review-running",
      detail: expect.stringContaining("running bun test"),
    });
    expect(row(d, started.job.job).state).toBe("reviewing");
  });

  test("an unreadable pane still stalls on its own clock, never reported as healthy", async () => {
    const { w, d, started } = await laneReview();
    w.processInfoFails = true;
    w.clock += 31 * 60_000;
    const events = await drainReviewRuns(d);
    expect(events).toContainEqual({
      lane: "fix-login",
      action: "review-failed",
      detail: expect.stringContaining("reviewer_timeout"),
    });
    const stalled = row(d, started.job.job);
    expect(stalled).toMatchObject({ state: "failed", stop: "reviewer_timeout" });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("reviewer_timeout");
  });

  test("duty tells the lead once when a review passes the slow mark and leaves it running", async () => {
    const { d, started, lead } = await laneReview();
    await drainReviewRuns(d, { longMs: 0 });
    const slow = lead.received.filter((m) => m.startsWith("[REVIEW lane fix-login] still running"));
    expect(slow).toHaveLength(1);
    expect(slow[0]).toContain("not interrupted");
    await drainReviewRuns(d, { longMs: 0 });
    expect(lead.received.filter((m) => m.startsWith("[REVIEW lane fix-login] still running"))).toHaveLength(1);
    expect(row(d, started.job.job).state).toBe("reviewing");
    expect(row(d, started.job.job).slowNotifiedAt).toBeDefined();
  });
  test("a verdict written at the reviewer's own checkout is found through verdictAt", async () => {
    const { d, started } = await laneReview();
    const own = join(started.job.dir, "checkout-verdict.txt");
    writeRunJob(d.store.root, { ...started.job, verdictAt: own });
    await writeVerdict(started.job, "CLEAR");
    await Bun.write(own, "VERDICT: BLOCK\n");
    await drainReviewRuns(d);
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("CLEAR");
  });
  test("a verdict in verdict.txt is recorded after the pane is already gone", async () => {
    const { w, d, started } = await laneReview();
    await writeVerdict(started.job, "CLEAR");
    w.panes.delete("w1:p3");
    await drainReviewRuns(d);
    expect(row(d, started.job.job)).toMatchObject({ state: "done", verdict: "CLEAR" });
    expect(row(d, started.job.job).stop).toBeUndefined();
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("CLEAR");
  });

  test("a verdict in verdict.txt is recorded after the pane has sat silent past the stall window", async () => {
    const { w, d, started } = await laneReview();
    await writeVerdict(started.job, "BLOCK");
    w.clock += 31 * 60_000;
    await drainReviewRuns(d);
    expect(row(d, started.job.job)).toMatchObject({ state: "done", verdict: "BLOCK" });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("BLOCK");
  });

  test("a pane that is gone with no verdict is still reviewer_dead, and still retries once", async () => {
    const { w, d, started } = await laneReview();
    w.panes.delete("w1:p3");
    await drainReviewRuns(d);
    expect(row(d, started.job.job)).toMatchObject({ state: "failed", stop: "reviewer_dead" });
    expect(row(d, started.job.job).retryJob).toBeDefined();
  });

  test("a pane silent past the stall window with no verdict is still reviewer_timeout", async () => {
    const { w, d, started } = await laneReview();
    w.clock += 31 * 60_000;
    await drainReviewRuns(d);
    expect(row(d, started.job.job)).toMatchObject({ state: "failed", stop: "reviewer_timeout" });
  });

  test("a PR review records its model and its review_completed event at the reviewed head", async () => {
    const { w, d } = setup();
    gh(w);
    const started = await startPrReview(d, "o/r#7", { model: "some/model" });
    await Bun.write(join(started.job.dir, "verdict.txt"), "VERDICT: CLEAR\n");
    await dutyTick(d);
    expect(d.store.receipt("o/r#7", tip)).toMatchObject({ verdict: "CLEAR", model: "review-session some/model" });
    expect(
      w.usage.filter((e) => e.name === "dori.review_completed").map((e) => (e as { verdict: string }).verdict),
    ).toEqual(["CLEAR"]);
    expect(row(d, started.job.job).receipt).toBe(d.store.receipts.receiptPath("o/r#7", tip));
  });

  test("a lane review names the default reviewer and records exactly one review_completed event", async () => {
    const { w, d, started } = await laneReview();
    await writeVerdict(started.job, "BLOCK");
    await dutyTick(d);
    expect(d.store.laneReceipt("fix-login", tip)?.reviewer).toBe("review-session");
    expect(
      w.usage.filter((e) => e.name === "dori.review_completed").map((e) => (e as { verdict: string }).verdict),
    ).toEqual(["BLOCK"]);
  });
});
