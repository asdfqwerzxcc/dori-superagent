import { describe, expect, test } from "bun:test";
import { mergeGate } from "../src/gate.ts";
import type { Deps } from "../src/harness.ts";
import { laneGate } from "../src/lane-gate.ts";
import { ready, startLane } from "../src/lanes.ts";
import { readRunJob, runPath } from "../src/review-run.ts";
import { startLaneReview, startPrReview } from "../src/review-session.ts";
import { drainReviewRuns } from "../src/review-supervise.ts";
import { fakeGit, type Repo } from "./fake-git.ts";
import { setup } from "./harness-setup.ts";

// r1: a failed or in-flight re-review at a head invalidates the older CLEAR receipt at that head.
const head = "a".repeat(40);
const base = "b".repeat(40);
const tip = "c".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";

type GhResult = { readonly code: number; readonly stdout: string; readonly stderr?: string };
const green: GhResult = { code: 0, stdout: JSON.stringify([{ name: "test", bucket: "pass" }]) };

function gh(w: ReturnType<typeof setup>["w"], headSha: string = head) {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: headSha, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x\n+line\n" };
    if (argv[1] === "checks") return green;
    if (argv[0] === "api") return { code: 0, stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }) };
    if (argv[1] === "merge") return { code: 0, stdout: "" };
    return { code: 1, stdout: "" };
  };
}

const clear = (d: Deps, pr: string, sha: string = head) =>
  d.store.saveReceipt({
    pr,
    sha,
    verdict: "CLEAR",
    model: "review-session",
    at: d.now(),
    summary: "review session j1",
  });

describe("PR receipts at one head: a re-review clears the older CLEAR", () => {
  test("a plan that fails after the head is known still leaves no CLEAR receipt", async () => {
    const { w, d } = setup();
    gh(w);
    clear(d, "o/r#70");
    expect(await mergeGate(d, "o/r#70", { dryRun: true })).toBe(`MERGE_OK o/r#70 head=${head} (dry run)`);
    // gh answers the head, then fails the diff the plan needs: the call throws after the head was fixed.
    w.gh = (argv) =>
      argv[1] === "view"
        ? { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) }
        : argv[1] === "diff"
          ? { code: 1, stdout: "", stderr: "HTTP 502: bad gateway" }
          : { code: 1, stdout: "" };
    await expect(startPrReview(d, "o/r#70", {})).rejects.toThrow("HTTP 502");
    expect(d.store.receipt("o/r#70", head)).toBeUndefined();
    await expect(mergeGate(d, "o/r#70")).rejects.toThrow("no review receipt");
  });

  test("starting a re-review drops the CLEAR receipt at that head before the reviewer decides", async () => {
    const { w, d } = setup();
    gh(w);
    clear(d, "o/r#70");
    expect(await mergeGate(d, "o/r#70", { dryRun: true })).toBe(`MERGE_OK o/r#70 head=${head} (dry run)`);

    await startPrReview(d, "o/r#70", {});
    expect(d.store.receipt("o/r#70", head)).toBeUndefined();
    await expect(mergeGate(d, "o/r#70")).rejects.toThrow("no review receipt");
  });

  test("a failed re-review at the same head leaves no CLEAR receipt and refuses merge", async () => {
    const { w, d } = setup();
    gh(w);
    clear(d, "o/r#70");
    const started = await startPrReview(d, "o/r#70", {});
    w.clock += 31 * 60_000;
    await drainReviewRuns(d);
    expect(readRunJob(runPath(d.store.root, started.job.job))).toMatchObject({ state: "failed" });
    expect(d.store.receipt("o/r#70", head)).toBeUndefined();
    await expect(mergeGate(d, "o/r#70")).rejects.toThrow("no review receipt");
  });

  test("a failed review at one head leaves another head's receipt untouched", async () => {
    const { w, d } = setup();
    const older = "d".repeat(40);
    clear(d, "o/r#72", older);
    gh(w, head);
    await startPrReview(d, "o/r#72", {});
    w.clock += 31 * 60_000;
    await drainReviewRuns(d);
    expect(d.store.receipt("o/r#72", older)?.verdict).toBe("CLEAR");
    expect(d.store.receipt("o/r#72", head)).toBeUndefined();
    gh(w, older);
    expect(await mergeGate(d, "o/r#72", { dryRun: true })).toBe(`MERGE_OK o/r#72 head=${older} (dry run)`);
  });
});

const laneWorld = async () => {
  const s = setup();
  const repo: Repo = { head: base, mergeBase: base, diff };
  fakeGit(s.w, repo);
  await startLane(s.d, "fix-login", s.brief, { group: "w1" });
  await ready(s.d, "fix-login", "fixed", ["file:///fix-login"]);
  repo.head = tip;
  return { ...s, repo };
};

const clearLane = (d: Deps) =>
  d.store.saveLaneReceipt({
    lane: "fix-login",
    verdict: "CLEAR",
    base,
    tip,
    brief: d.store.lane("fix-login")!.brief,
    reviewer: "review-session",
    at: d.now(),
    summary: "review session j1",
  });

describe("lane receipts at one tip: a re-review clears the older CLEAR", () => {
  test("starting a re-review drops the CLEAR lane receipt at that tip and dori done refuses", async () => {
    const { d } = await laneWorld();
    clearLane(d);
    expect((await laneGate(d, d.store.lane("fix-login")!)).ok).toBe(true);

    await startLaneReview(d, "fix-login", {});
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
    const gate = await laneGate(d, d.store.lane("fix-login")!);
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toContain("a review is running");
  });

  test("a CLEAR that landed while the attempt ran is removed again when the attempt fails", async () => {
    const { w, d } = await laneWorld();
    const started = await startLaneReview(d, "fix-login", {});
    d.store.saveLaneReceipt({
      lane: "fix-login",
      verdict: "CLEAR",
      base,
      tip,
      brief: d.store.lane("fix-login")!.brief,
      reviewer: "lead --attest",
      at: d.now(),
      summary: "attested mid-review",
    });
    w.clock += 31 * 60_000;
    await drainReviewRuns(d);
    expect(readRunJob(runPath(d.store.root, started.job.job))).toMatchObject({ state: "failed" });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("reviewer_timeout");
  });

  test("a reviewer that dies leaves a failure receipt, never the older CLEAR", async () => {
    const { w, d } = await laneWorld();
    clearLane(d);
    const started = await startLaneReview(d, "fix-login", {});
    w.clock += 31 * 60_000;
    await drainReviewRuns(d);
    expect(readRunJob(runPath(d.store.root, started.job.job))).toMatchObject({ state: "failed" });
    const receipt = d.store.laneReceipt("fix-login", tip);
    expect(receipt?.verdict).toBe("reviewer_timeout");
    const gate = await laneGate(d, d.store.lane("fix-login")!);
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toContain("reviewer_timeout");
  });

  test("a reader's CLEAR at another tip is untouched by a review of this tip", async () => {
    const { d, repo } = await laneWorld();
    const older = "e".repeat(40);
    d.store.saveLaneReceipt({
      lane: "fix-login",
      verdict: "CLEAR",
      base,
      tip: older,
      brief: d.store.lane("fix-login")!.brief,
      reviewer: "review-session",
      at: d.now(),
      summary: "earlier tip",
    });
    repo.head = tip;
    await startLaneReview(d, "fix-login", {});
    expect(d.store.laneReceipt("fix-login", older)?.verdict).toBe("CLEAR");
  });
});
