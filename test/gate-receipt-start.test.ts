import { describe, expect, test } from "bun:test";
import { mergeGate } from "../src/gate.ts";
import { startLane, ready } from "../src/lanes.ts";
import { reviewLane } from "../src/review-lane.ts";
import { startBackgroundReview } from "../src/review-start.ts";
import { fakeGit, fakePatchId, type Repo } from "./fake-git.ts";
import { setup } from "./harness-setup.ts";

const head = "a".repeat(40);
const tip = "b".repeat(40);
const base = "c".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";

describe("receipts at one head: a new review start clears the earlier CLEAR", () => {
  test("a background PR review start invalidates the earlier CLEAR receipt and refuses merge", async () => {
    const { w, d } = setup();
    w.gh = (argv) => {
      if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
      if (argv[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "test", bucket: "pass" }]) };
      if (argv[0] === "api") return { code: 0, stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }) };
      return { code: 0, stdout: "" };
    };
    d.store.saveReceipt({ pr: "o/r#70", sha: head, verdict: "CLEAR", model: "m", at: 1, summary: "" });
    expect(await mergeGate(d, "o/r#70", { dryRun: true })).toBe(`MERGE_OK o/r#70 head=${head} (dry run)`);

    await startBackgroundReview(d, "o/r#70");
    expect(d.store.receipt("o/r#70", head)).toBeUndefined();
    await expect(mergeGate(d, "o/r#70", { dryRun: true })).rejects.toThrow("no review receipt");
  });

  test("a lane review start invalidates the earlier CLEAR receipt at the same tip", async () => {
    const { w, d, brief } = setup();
    const repo: Repo = { head: base, mergeBase: base, diff };
    fakeGit(w, repo);
    await startLane(d, "fix-login", brief, { group: "w1" });
    await ready(d, "fix-login", "fixed", ["file:///fix-login"]);
    repo.head = tip;
    const patchId = fakePatchId(diff);
    d.store.saveLaneReceipt({
      lane: "fix-login",
      verdict: "CLEAR",
      base,
      tip,
      patchId,
      contentId: patchId,
      brief,
      reviewer: "omo-native-gate-reviewer",
      at: 1,
      summary: "",
    });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("CLEAR");

    w.reviewer = () => ({ code: 9, stdout: "" });
    await expect(reviewLane(d, "fix-login")).rejects.toThrow("reviewer exited 9");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
    expect(d.store.receipts.laneReceipts("fix-login")).toEqual([]);
  });
});
