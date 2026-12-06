import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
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

describe("review supervision", () => {
  test("a verdict in verdict.txt records the lane receipt and closes the pane", async () => {
    const { w, d, started } = await laneReview();
    await writeVerdict(started.job, "CLEAR");
    const events = await dutyTick(d);
    expect(events).toContainEqual({
      lane: "fix-login",
      action: "review-done",
      detail: expect.stringContaining("CLEAR"),
    });
    const done = row(d, started.job.job);
    expect(done).toMatchObject({ state: "done", verdict: "CLEAR" });
    expect(done.closedAt).toBeDefined();
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("CLEAR");
    expect(w.panes.has("w1:p3")).toBe(false);
  });

  test("a BLOCK verdict records a BLOCK receipt, never a pass", async () => {
    const { d, started } = await laneReview();
    await writeVerdict(started.job, "BLOCK");
    await dutyTick(d);
    expect(row(d, started.job.job)).toMatchObject({ state: "done", verdict: "BLOCK" });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("BLOCK");
  });

  test("a silent pane past the stall window records reviewer_timeout and opens one new session", async () => {
    const { w, d, started } = await laneReview();
    w.clock += 31 * 60_000;
    const events = await dutyTick(d);
    expect(events).toContainEqual({
      lane: "fix-login",
      action: "review-failed",
      detail: expect.stringContaining("reviewer_timeout"),
    });
    const failed = row(d, started.job.job);
    expect(failed).toMatchObject({ state: "failed", stop: "reviewer_timeout" });
    expect(failed.error).toContain("no new output");
    const stalledReceipt = d.store.laneReceipt("fix-login", tip);
    expect(stalledReceipt?.verdict).toBe("reviewer_timeout");
    expect(stalledReceipt?.summary).toContain("no new output");
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).not.toBe("CLEAR");
    expect(failed.retryJob).toBeDefined();
    const retry = row(d, failed.retryJob!);
    expect(retry).toMatchObject({ state: "starting", retries: 1, fromJob: started.job.job });
  });

  test("the retry opens only once: a second pass never opens a third session", async () => {
    const { w, d, started } = await laneReview();
    w.clock += 31 * 60_000;
    await dutyTick(d);
    const retryJob = row(d, started.job.job).retryJob!;
    w.clock += 5 * 60_000;
    await dutyTick(d);
    await dutyTick(d);
    expect(row(d, started.job.job).retryJob).toBe(retryJob);
    expect(row(d, retryJob).retries).toBe(1);
  });

  test("a verdict the reviewer printed on its pane records the receipt even when no verdict.txt was written", async () => {
    const { w, d, started } = await laneReview();
    w.panes.get("w1:p3")!.screen = `Findings: none.\n\nVERDICT: CLEAR\n\n❯\n${"─".repeat(40)}`;
    await drainReviewRuns(d);
    expect(existsSync(join(started.job.dir, "verdict.txt"))).toBe(false);
    expect(row(d, started.job.job)).toMatchObject({ state: "done", verdict: "CLEAR" });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("CLEAR");
  });

  test("a printed verdict wins over a stale file the reviewer left from an earlier pass", async () => {
    const { w, d, started } = await laneReview();
    await writeVerdict(started.job, "BLOCK");
    w.panes.get("w1:p3")!.screen = "reconsidered\n\nVERDICT: CLEAR\n";
    await drainReviewRuns(d);
    expect(row(d, started.job.job)).toMatchObject({ state: "done", verdict: "CLEAR" });
  });

  test("a BLOCK printed on the pane records a BLOCK receipt, never a pass", async () => {
    const { w, d } = await laneReview();
    w.panes.get("w1:p3")!.screen = "HIGH src/x.ts:1 missing test\nVERDICT: BLOCK\n";
    await drainReviewRuns(d);
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("BLOCK");
  });

  test("a pane that mentions the verdict in prose records nothing and keeps running", async () => {
    const { w, d, started } = await laneReview();
    w.panes.get("w1:p3")!.screen = "I cannot give a VERDICT: CLEAR without reading x.ts.\n";
    await drainReviewRuns(d);
    expect(row(d, started.job.job).state).toBe("reviewing");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
  });

  test("a verdict printed through omo's one-column transcript gutter is still read", async () => {
    const { w, d, started } = await laneReview();
    w.panes.get("w1:p3")!.screen = ` Findings: none.\n\n VERDICT: CLEAR\n\n❯\n${"─".repeat(40)}`;
    await drainReviewRuns(d);
    expect(row(d, started.job.job)).toMatchObject({ state: "done", verdict: "CLEAR" });
  });

  test("an indented code block or a bullet on the pane still never decides", async () => {
    const { w, d, started } = await laneReview();
    w.panes.get("w1:p3")!.screen = " QUOTED EXAMPLE:\n\n     VERDICT: CLEAR\n\n - VERDICT: BLOCK\n";
    await drainReviewRuns(d);
    expect(row(d, started.job.job).state).toBe("reviewing");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
  });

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

  test("a PR review records the PR receipt at the reviewed head", async () => {
    const { w, d } = setup();
    gh(w);
    const started = await startPrReview(d, "o/r#7", {});
    await Bun.write(join(started.job.dir, "verdict.txt"), "VERDICT: CLEAR\n");
    await dutyTick(d);
    expect(d.store.receipt("o/r#7", tip)?.verdict).toBe("CLEAR");
    expect(row(d, started.job.job)).toMatchObject({ state: "done", verdict: "CLEAR" });
  });

  test("a lane that moved after its review refuses the verdict: the job fails, no receipt is written", async () => {
    const { w, d, started, repo } = await laneReview();
    await writeVerdict(started.job, "CLEAR");
    repo.head = "c".repeat(40);
    repo.diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 2;\n";
    await dutyTick(d);
    expect(row(d, started.job.job)).toMatchObject({ state: "failed", stop: "reviewer_dead" });
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
    expect(w.panes.has("w1:p3")).toBe(false);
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
  test("the lead's done notice names the lane and never asks for an attestation duty already wrote", async () => {
    const { d, started, lead } = await laneReview();
    await writeVerdict(started.job, "CLEAR");
    await dutyTick(d);
    const notice = lead.received.find((m) => m.startsWith("[REVIEW lane fix-login] CLEAR"));
    expect(notice).toBeDefined();
    expect(notice).not.toContain("undefined");
    expect(notice).not.toContain("--attest");
    expect(notice).toContain("dori merge fix-login");
  });
});
