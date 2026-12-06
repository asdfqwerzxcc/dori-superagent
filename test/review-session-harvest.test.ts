import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { ready, startLane } from "../src/lanes.ts";
import { queueLaneReview } from "../src/review-queue.ts";
import { drainReviewRuns } from "../src/review-drain.ts";
import { readRunJob, reviewVerdictPath, runPath, writeRunJob } from "../src/review-run.ts";
import type { World } from "./fake.ts";
import { fakeGit, type Repo } from "./fake-git.ts";
import { setup } from "./harness-setup.ts";

const pr = "o/r#7";
const head = "a".repeat(40);
const base = "c".repeat(40);
const tip = "b".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";

type Deps = ReturnType<typeof setup>["d"];

function sessionRow(d: Deps, job: string, extra: { readonly sha?: string; readonly lane?: string } = {}) {
  const verdictPath = reviewVerdictPath(d.store.root, job);
  writeRunJob(d.store.root, {
    job,
    pr,
    state: "starting",
    startedAt: d.now(),
    log: "",
    sha: extra.sha ?? head,
    session: "w12:p16",
    verdictPath,
    ...(extra.lane === undefined ? {} : { lane: extra.lane }),
  });
  return verdictPath;
}

function fakeHead(w: World, sha = head): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: sha, title: "t", body: "b" }) };
    return { code: 1, stdout: "" };
  };
}

async function laneLane(w: World, d: Deps, brief: string): Promise<void> {
  const repo: Repo = { head: base, mergeBase: base, diff };
  fakeGit(w, repo);
  await startLane(d, "fix-login", brief, { group: "w1" });
  await ready(d, "fix-login", "done", ["file:///x"]);
  repo.head = tip;
  await queueLaneReview(d, "fix-login", undefined);
}

describe("a session reviewer's verdict is harvested by duty", () => {
  test("a PR review's verdict file becomes the receipt and the row is done, with no lead in the loop", async () => {
    const { d, w } = setup();
    fakeHead(w);
    const job = "session-job-1";
    writeFileSync(sessionRow(d, job), "VERDICT: BLOCK\n");

    const events = await drainReviewRuns(d, { launchMs: 0 });

    expect(readRunJob(runPath(d.store.root, job))?.state).toBe("done");
    expect(readRunJob(runPath(d.store.root, job))?.verdict).toBe("BLOCK");
    expect(d.store.receipt(pr, head)?.verdict).toBe("BLOCK");
    expect(events.some((e) => e.action === "review-done")).toBe(true);
  });

  test("a lane review's verdict file becomes the lane receipt and the row is done", async () => {
    const { d, w, brief } = setup();
    await laneLane(w, d, brief);
    const job = "session-lane-1";
    writeFileSync(sessionRow(d, job, { sha: tip, lane: "fix-login" }), "VERDICT: BLOCK\n");

    const events = await drainReviewRuns(d, { launchMs: 0 });

    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("BLOCK");
    expect(readRunJob(runPath(d.store.root, job))?.state).toBe("done");
    expect(readRunJob(runPath(d.store.root, job))?.verdict).toBe("BLOCK");
    expect(events.some((e) => e.action === "review-done")).toBe(true);
  });

  test("a row whose verdict file says CLEAR is CLEAR, never assumed from its absence", async () => {
    const { d, w } = setup();
    fakeHead(w);
    const job = "session-job-2";
    writeFileSync(sessionRow(d, job), "preamble\n**VERDICT: CLEAR**\n");

    await drainReviewRuns(d, { launchMs: 0 });

    expect(readRunJob(runPath(d.store.root, job))?.verdict).toBe("CLEAR");
    expect(d.store.receipt(pr, head)?.verdict).toBe("CLEAR");
  });

  test("a verdict file with no verdict line leaves no receipt and never reads as CLEAR", async () => {
    const { d, w } = setup();
    fakeHead(w);
    const job = "session-job-3";
    writeFileSync(sessionRow(d, job), "no verdict line here\n");

    await drainReviewRuns(d, { launchMs: 0 });

    expect(d.store.receipt(pr, head)).toBeUndefined();
    expect(readRunJob(runPath(d.store.root, job))?.state).toBe("failed");
  });

  test("a verdict that earned no receipt is reported with its reason, not skipped in silence", async () => {
    const { d, w } = setup();
    const moved = "d".repeat(40);
    fakeHead(w, moved);
    const job = "session-job-4";
    writeFileSync(sessionRow(d, job, { sha: head }), "VERDICT: CLEAR\n");

    const events = await drainReviewRuns(d, { launchMs: 0 });

    const failed = events.find((e) => e.action === "review-failed");
    expect(typeof failed?.detail).toBe("string");
    expect(failed?.detail ?? "").toContain("no longer the head");
    expect(d.store.receipt(pr, head)).toBeUndefined();
  });
});
