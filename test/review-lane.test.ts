import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { done, ready, startLane } from "../src/lanes.ts";
import { reviewLane } from "../src/review-lane.ts";
import { fakeGit, fakePatchId, type Repo } from "./fake-git.ts";
import { isSandboxGit } from "./fake-sandbox-git.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const base = "a".repeat(40);
const tip = "b".repeat(40);
const other = "c".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";
const stalled = (): Promise<{ code: number; stdout: string }> => new Promise(() => {});

async function world() {
  const s = setup();
  const repo: Repo = { head: base, mergeBase: base, diff };
  fakeGit(s.w, repo);
  await startLane(s.d, "fix-login", s.brief, { group: "w1" });
  await ready(s.d, "fix-login", "fixed", ["file:///fix-login"]);
  repo.head = tip;
  return { ...s, repo };
}

const review = (d: Parameters<typeof reviewLane>[0], extra: readonly string[] = []) =>
  captureIo(() => main(["review", "fix-login", ...extra], d));

describe("single-command lane review", () => {
  test("dori review <lane-key> runs one fresh reviewer and writes the lane receipt itself", async () => {
    const { w, d } = await world();
    const result = await review(d);
    expect(result).toEqual({ code: 0, out: `REVIEW fix-login tip=${tip} self-check passed` });
    expect(w.reviewer).toBeDefined();
    const reviewers = w.calls.filter((call) => call.cmd === "omo");
    expect(reviewers).toHaveLength(1);
    const receipt = JSON.parse(readFileSync(join(d.store.root, "receipts", `lane_fix-login@${tip}.json`), "utf8"));
    const patchId = fakePatchId(diff);
    expect(receipt).toEqual({
      lane: "fix-login",
      verdict: "CLEAR",
      base,
      tip,
      patchId,
      contentId: patchId,
      reviewedTip: tip,
      brief: d.store.lane("fix-login")!.brief,
      reviewer: "default",
      at: d.now(),
      summary: "VERDICT: CLEAR",
    });
    expect(readFileSync(d.store.laneDiffPath("fix-login", tip), "utf8")).toBe(diff);
    expect(await done(d, "fix-login")).toBeUndefined();
  });

  test("the --lane selector is the same single command and prints the same result", async () => {
    const { w, d } = await world();
    const result = await captureIo(() => main(["review", "--lane", "fix-login"], d));
    expect(result).toEqual({ code: 0, out: `REVIEW fix-login tip=${tip} self-check passed` });
    expect(w.calls.filter((call) => call.cmd === "omo")).toHaveLength(1);
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("CLEAR");
  });

  test("a hook reviewer receives the lane variables and writes the receipt without a sandbox", async () => {
    const { w, d } = await world();
    writeFileSync(
      join(d.store.root, "config.json"),
      JSON.stringify({
        hooks: { reviewCommand: ["reviewer-hook", "{key}", "{base}", "{tip}", "{diffPath}", "{checkout}"] },
      }),
    );
    w.reviewer = () => ({ code: 0, stdout: "HIGH src/x.ts:1 bug\nVERDICT: BLOCK" });
    const result = await review(d);
    expect(result).toEqual({ code: 1, out: `REVIEW fix-login tip=${tip} self-check blocked` });
    const call = w.calls.find((c) => c.cmd === "reviewer-hook");
    expect(call?.argv).toEqual([
      "fix-login",
      base,
      tip,
      d.store.laneDiffPath("fix-login", tip),
      d.store.lane("fix-login")!.worktree!,
    ]);
    expect(w.calls.filter((c) => c.cmd === "git")).not.toContainEqual(
      expect.objectContaining({ argv: expect.arrayContaining(["init"]) }),
    );
    const receipt = d.store.laneReceipt("fix-login", tip);
    expect(receipt?.verdict).toBe("BLOCK");
    expect(receipt?.reviewer).toBe("hook");
    expect(receipt?.summary).toContain("HIGH src/x.ts:1 bug");
  });

  test("a hook reviewer receives the rendered lane prompt as {text}", async () => {
    const { w, d } = await world();
    writeFileSync(
      join(d.store.root, "config.json"),
      JSON.stringify({ hooks: { reviewCommand: ["reviewer-hook", "{text}"] } }),
    );
    let seen = "";
    w.reviewer = (argv) => {
      seen = argv.join("\n");
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect(await review(d)).toEqual({ code: 0, out: `REVIEW fix-login tip=${tip} self-check passed` });
    expect(seen).toContain("Review the work of lane fix-login");
    expect(seen).toContain("Fix the flaky login test.");
    expect(seen).toContain("+export const x = 1;");
    expect(seen).not.toContain("{{");
  });

  test("a lane that moves while the reviewer runs is refused as stale and writes no receipt", async () => {
    const { w, d, repo } = await world();
    w.reviewer = () => {
      repo.head = other;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    await expect(review(d)).rejects.toThrow("moved during review");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
    expect(d.store.laneReceipt("fix-login", other)).toBeUndefined();
  });

  test("a timed-out review at an unmoved tip records BLOCK and refreshes lane.tipSha", async () => {
    const { w, d } = await world();
    w.reviewer = (_argv, options) => {
      options?.onStdout?.("partial output\n");
      return stalled();
    };
    await expect(
      reviewLane(d, "fix-login", undefined, { timeoutMs: 60, progressMs: 10, onProgress: () => {} }),
    ).rejects.toThrow("timed out");
    const receipt = d.store.laneReceipt("fix-login", tip);
    expect(receipt?.verdict).toBe("BLOCK");
    expect(receipt?.summary).toContain("Unverified");
    expect(d.store.lane("fix-login")!.tipSha).toBe(tip);
    expect(readdirSync(join(d.store.root, "receipts")).filter((name) => name.endsWith(".review.txt"))).toEqual([
      `lane_fix-login@${tip}.review.txt`,
    ]);
  });

  test("a timed-out review whose lane tip moved writes no receipt, no review text, and leaves tipSha alone", async () => {
    const { w, d, repo } = await world();
    w.reviewer = (_argv, options) => {
      repo.head = other;
      options?.onStdout?.("partial output\n");
      return stalled();
    };
    await expect(
      reviewLane(d, "fix-login", undefined, { timeoutMs: 60, progressMs: 10, onProgress: () => {} }),
    ).rejects.toThrow("timed out");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
    expect(d.store.laneReceipt("fix-login", other)).toBeUndefined();
    expect(d.store.receipts.laneReceipts("fix-login")).toEqual([]);
    expect(readdirSync(join(d.store.root, "receipts")).filter((name) => name.endsWith(".review.txt"))).toEqual([]);
    expect(d.store.lane("fix-login")!.tipSha).toBe(base);
  });

  test("the review lock stays held through the post-review recheck and receipt write", async () => {
    const { w, d } = await world();
    const lockPath = join(d.store.root, "receipts", `lane_fix-login@${tip}.json.lock`);
    const realExec = d.exec;
    let reviewerDone = false;
    let enteredRecheck!: () => void;
    const recheckStarted = new Promise<void>((resolve) => (enteredRecheck = resolve));
    let allowRecheck!: () => void;
    const recheckGate = new Promise<void>((resolve) => (allowRecheck = resolve));
    let paused = false;
    const deps: typeof d = {
      ...d,
      exec: async (cmd, argv, options) => {
        if (reviewerDone && !paused && cmd === "git" && !isSandboxGit(argv)) {
          paused = true;
          enteredRecheck();
          await recheckGate;
        }
        return realExec(cmd, argv, options);
      },
    };
    let lockAtSave: boolean | undefined;
    const saveLaneReceipt = d.store.saveLaneReceipt.bind(d.store);
    d.store.saveLaneReceipt = (receipt) => {
      lockAtSave = existsSync(lockPath);
      saveLaneReceipt(receipt);
    };
    const baseReviewer = w.reviewer;
    w.reviewer = async (argv, options) => {
      const result = await baseReviewer(argv, options);
      reviewerDone = true;
      return result;
    };

    const first = reviewLane(deps, "fix-login");
    await recheckStarted;
    expect(existsSync(lockPath)).toBe(true);
    await expect(reviewLane(deps, "fix-login")).rejects.toThrow("already in progress");
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
    allowRecheck();
    expect(await first).toMatchObject({ verdict: "CLEAR", tip, kept: false });
    expect(lockAtSave).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("CLEAR");
  });

  test("manual --attest and queue flags are refused as removed", async () => {
    const { d } = await world();
    await expect(main(["review", "fix-login", "--attest"], d)).rejects.toThrow("--attest was removed");
    await expect(main(["review", "--lane", "fix-login", "--restart"], d)).rejects.toThrow("--restart was removed");
    await expect(main(["review", "--lane", "fix-login", "--legacy-kill"], d)).rejects.toThrow(
      "--legacy-kill was removed",
    );
  });
});
