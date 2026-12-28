import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pickLaneReceipt } from "../src/lane-patch.ts";
import { done, ready, startLane } from "../src/lanes.ts";
import { reviewLane } from "../src/review-lane.ts";
import type { LaneReceipt } from "../src/store-types.ts";
import { fakeGit, type Repo } from "./fake-git.ts";
import { setup } from "./harness-setup.ts";

const base = "a".repeat(40);
const tip = "b".repeat(40);
const rebased = "c".repeat(40);
const other = "d".repeat(40);
const patch = "1".repeat(40);
const changed = "2".repeat(40);
const content = "3".repeat(40);
const otherContent = "4".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";
const changedDiff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 2;\n";
const spacedDiff = "diff --git a/src/x.ts b/src/x.ts\n+export const x =  1;\n";

const receipt = (over: Partial<LaneReceipt>): LaneReceipt => ({
  lane: "fix-login",
  verdict: "CLEAR",
  base,
  tip,
  brief: "brief",
  reviewer: "reviewer",
  at: 1,
  summary: "",
  ...over,
});

async function laneWorld() {
  const s = setup();
  const repo: Repo = { head: base, mergeBase: base, diff, patchId: patch };
  fakeGit(s.w, repo);
  await startLane(s.d, "fix-login", s.brief, { group: "w1" });
  await ready(s.d, "fix-login", "fixed", ["file:///fix-login"]);
  repo.head = tip;
  const review = async (verdict: "CLEAR" | "BLOCK" = "CLEAR") => {
    s.w.reviewer = () => ({ code: 0, stdout: verdict === "CLEAR" ? "VERDICT: CLEAR" : "VERDICT: BLOCK" });
    return reviewLane(s.d, "fix-login");
  };
  return { ...s, repo, review };
}

describe("patch-id receipt judgment", () => {
  test("an exact tip wins; another tip is covered only by the same patch content", () => {
    const older = receipt({ tip, patchId: patch, contentId: content });
    expect(pickLaneReceipt([older], tip, changed, otherContent)).toBe(older);
    expect(pickLaneReceipt([older], rebased, patch, content)).toBe(older);
    expect(pickLaneReceipt([older], rebased, changed, otherContent)).toBeUndefined();
    expect(pickLaneReceipt([older], rebased, undefined, undefined)).toBeUndefined();
    // The stable id ignores whitespace; the content id does not, so a whitespace-only edit is not covered.
    expect(pickLaneReceipt([older], rebased, patch, otherContent)).toBeUndefined();
  });

  test("a receipt written before contentId covers only its exact tip", () => {
    const legacy = receipt({ tip, patchId: patch });
    expect(pickLaneReceipt([legacy], tip, patch, content)).toBe(legacy);
    expect(pickLaneReceipt([legacy], rebased, patch, content)).toBeUndefined();
  });

  test("a BLOCK for the same patch beats a CLEAR, even at the exact tip", () => {
    const clear = receipt({ tip, patchId: patch, contentId: content, at: 99 });
    const block = receipt({ tip: other, verdict: "BLOCK", patchId: patch, contentId: content, at: 1 });
    const otherBlock = receipt({ tip: other, verdict: "BLOCK", patchId: patch, contentId: otherContent, at: 2 });
    expect(pickLaneReceipt([clear, block], rebased, patch, content)?.verdict).toBe("BLOCK");
    expect(pickLaneReceipt([clear, block], tip, patch, content)?.verdict).toBe("BLOCK");
    expect(pickLaneReceipt([clear, otherBlock], rebased, patch, content)?.verdict).toBe("CLEAR");
  });

  test("a legacy BLOCK without contentId still blocks a same-patch CLEAR", () => {
    const clear = receipt({ tip, patchId: patch, contentId: content, at: 99 });
    const legacy = receipt({ tip: other, verdict: "BLOCK", patchId: patch, at: 1 });
    expect(pickLaneReceipt([clear, legacy], rebased, patch, content)).toBe(legacy);
    expect(pickLaneReceipt([clear, legacy], tip, patch, content)).toBe(legacy);
  });
});

describe("patch-id lane reviews", () => {
  test("single-command review records both ids and a rebase-only move keeps the CLEAR receipt", async () => {
    const { d, repo, review } = await laneWorld();
    expect(await review()).toMatchObject({ verdict: "CLEAR", tip, kept: false });
    const written = d.store.laneReceipt("fix-login", tip);
    expect(written?.patchId).toBe(patch);
    expect(written?.contentId).toBe(patch);
    expect(written?.reviewedTip).toBe(tip);

    repo.head = rebased;
    expect(await done(d, "fix-login")).toBeUndefined();
    expect(d.store.lane("fix-login")!.status).toBe("done");
  });

  test("a changed patch is not covered: done still refuses and asks for a review", async () => {
    const { d, repo, review } = await laneWorld();
    await review();
    repo.head = rebased;
    repo.ancestor = false;
    repo.patchId = changed;
    await expect(done(d, "fix-login")).rejects.toThrow("no review receipt");
    expect(d.store.lane("fix-login")!.status).toBe("ready");
  });

  test("a whitespace-only edit after review moves contentId and is refused", async () => {
    const { d, repo, review } = await laneWorld();
    delete repo.patchId;
    await review();
    const written = d.store.laneReceipt("fix-login", tip);
    expect(written?.patchId).toBe(written?.contentId);
    repo.head = rebased;
    repo.diff = spacedDiff;
    repo.ancestor = false;
    await expect(done(d, "fix-login")).rejects.toThrow("no review receipt");
    expect(d.store.laneReceipt("fix-login", rebased)).toBeUndefined();
  });

  test("a same-patch BLOCK cannot be cleared by moving only the SHA", async () => {
    const { d, repo, review } = await laneWorld();
    await review("BLOCK");
    repo.head = rebased;
    await expect(done(d, "fix-login")).rejects.toThrow("is BLOCK");
    const kept = await review();
    expect(kept).toMatchObject({ verdict: "BLOCK", tip: rebased, kept: true });
    expect(d.store.laneReceipt("fix-login", rebased)).toBeUndefined();
  });

  test("a kept same-patch BLOCK preserves its audit text and writes no CLEAR text", async () => {
    const { d, repo, review } = await laneWorld();
    await review("BLOCK");
    const reviewPath = join(d.store.root, "receipts", `lane_fix-login@${tip}.review.txt`);
    expect(readFileSync(reviewPath, "utf8")).toBe("VERDICT: BLOCK");

    const same = await review();
    expect(same).toMatchObject({ verdict: "BLOCK", tip, kept: true });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("BLOCK");
    expect(readFileSync(reviewPath, "utf8")).toBe("VERDICT: BLOCK");

    repo.head = rebased;
    const moved = await review();
    expect(moved).toMatchObject({ verdict: "BLOCK", tip: rebased, kept: true });
    expect(d.store.laneReceipt("fix-login", rebased)).toBeUndefined();
    expect(existsSync(join(d.store.root, "receipts", `lane_fix-login@${rebased}.review.txt`))).toBe(false);
  });

  test("a same-patch BLOCK beats an exact-tip CLEAR after the SHA moves back", async () => {
    const { d, repo, review } = await laneWorld();
    await review();
    repo.head = rebased;
    await review("BLOCK");
    repo.head = tip;
    await expect(done(d, "fix-login")).rejects.toThrow("is BLOCK");
  });

  test("review refuses a lane that moved its tip while the reviewer ran", async () => {
    const { w, d, repo } = await laneWorld();
    w.reviewer = () => {
      repo.head = other;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    await expect(reviewLane(d, "fix-login")).rejects.toThrow("moved during review");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
  });

  test("review refuses a lane whose diff changed under the same tip", async () => {
    const { w, d, repo } = await laneWorld();
    delete repo.patchId;
    w.reviewer = () => {
      repo.diff = changedDiff;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    await expect(reviewLane(d, "fix-login")).rejects.toThrow("changed while under review");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
  });

  test("review fails closed when git does not support patch-id --verbatim", async () => {
    const { d, repo, review } = await laneWorld();
    repo.patchIdVerbatimFails = "error: unknown option `verbatim'";
    await expect(review()).rejects.toThrow("does not support git patch-id --verbatim");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
  });

  test("review refuses an empty or net-zero lane diff", async () => {
    const { d, repo, review } = await laneWorld();
    repo.diff = "";
    await expect(review()).rejects.toThrow("empty or net-zero");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
  });

  test("done --rebase keeps the CLEAR receipt when the rebase leaves the patch unchanged", async () => {
    const { d, repo, review } = await laneWorld();
    await review();
    repo.head = rebased;
    repo.ancestor = false;
    repo.worktreeHead = other;
    expect(await done(d, "fix-login", { rebase: true })).toBeUndefined();
    expect(d.store.lane("fix-login")!.baseSha).toBe(rebased);
  });

  test("done refuses a legacy BLOCK for the same patch even with an exact CLEAR", async () => {
    const { d, review } = await laneWorld();
    await review();
    d.store.saveLaneReceipt(receipt({ tip: other, verdict: "BLOCK", patchId: patch, at: 99 }));
    await expect(done(d, "fix-login")).rejects.toThrow("is BLOCK");
  });

  test("the gate fails closed with an explicit error when git cannot inspect the lane diff", async () => {
    const { d, repo, review } = await laneWorld();
    await review();
    d.store.saveLaneReceipt(
      receipt({ tip: other, verdict: "BLOCK", patchId: changed, contentId: otherContent, at: 2 }),
    );
    repo.diffFails = "fatal: unable to read tree deadbeef";
    await expect(done(d, "fix-login")).rejects.toThrow("cannot inspect");
  });

  test("a receipt written before patch-id still gates its exact tip", async () => {
    const { d } = await laneWorld();
    d.store.saveLaneReceipt(receipt({ tip }));
    expect(d.store.laneReceipt("fix-login", tip)?.patchId).toBeUndefined();
    expect(await done(d, "fix-login")).toBeUndefined();
  });

  test("an exact CLEAR still gates a net-zero tip when another patch has a BLOCK", async () => {
    const { d, repo, review } = await laneWorld();
    await review();
    d.store.saveLaneReceipt(
      receipt({ tip: other, verdict: "BLOCK", patchId: changed, contentId: otherContent, at: 2 }),
    );
    repo.diff = "";
    expect(await done(d, "fix-login")).toBeUndefined();
    expect(d.store.lane("fix-login")!.status).toBe("done");
  });
});
