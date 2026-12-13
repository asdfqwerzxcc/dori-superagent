import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { HOSTNAME } from "../src/process-identity.ts";
import { liveSandboxes, registerLiveSandbox, unregisterLiveSandbox } from "../src/review-sandbox-live.ts";
import { review } from "../src/review-pr.ts";
import { writeRunJob } from "../src/review-run.ts";
import { cleanupReviewSandbox, type ReviewSandboxCleanup } from "../src/review-sandbox.ts";
import { runReviewJob } from "../src/review-worker.ts";
import { startBackgroundReview } from "../src/review-start.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const head = "a".repeat(40);

function gh(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x\n+line\n" };
    return { code: 1, stdout: "" };
  };
}

describe("background gate review sandbox cleanup", () => {
  test("review --sweep-sandboxes --apply removes recorded orphan directories", async () => {
    const { d } = setup();
    cleanupReviewSandbox(d.store.root, join(d.store.root, "missing-sandbox"), "job-1", {
      maxAttempts: 1,
      remove: () => {
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      },
    });
    const result = await captureIo(() => main(["review", "--sweep-sandboxes", "--apply"], d));
    expect(result.code).toBe(0);
    expect(result.out).toContain("REVIEW_SANDBOX_SWEEP attempted=1 removed=1 remaining=0");
  });

  test("an unrecorded leftover sandbox is reported, kept in a dry run, and removed only with --apply", async () => {
    const { d } = setup();
    const leftover = join(d.store.root, "review-sandbox", "o__r_9-leftover");
    mkdirSync(join(leftover, "repo"), { recursive: true });

    const dry = await captureIo(() => main(["review", "--sweep-sandboxes"], d));
    expect(dry.code).toBe(1);
    expect(dry.out).toContain(`REVIEW_SANDBOX_UNRECORDED ${leftover}`);
    expect(dry.out).toContain("unrecorded=1 dry-run");
    expect(existsSync(leftover)).toBe(true);

    const applied = await captureIo(() => main(["review", "--sweep-sandboxes", "--apply"], d));
    expect(applied.code).toBe(0);
    expect(applied.out).toContain("unrecorded=0");
    expect(existsSync(leftover)).toBe(false);
  });

  test("a sandbox a running review owns is not an unrecorded leftover", async () => {
    const { d } = setup();
    writeRunJob(d.store.root, { job: "o__r_7-running", pr: "o/r#7", state: "running", startedAt: 1, log: "log" });
    const live = join(d.store.root, "review-sandbox", "o__r_7-running");
    mkdirSync(live, { recursive: true });

    const result = await captureIo(() => main(["review", "--sweep-sandboxes"], d));
    expect(result.out).toContain("unrecorded=0");
    expect(existsSync(live)).toBe(true);
  });

  test("a foreground review's sandbox survives --apply while its reviewer runs", async () => {
    const { w, d } = setup();
    gh(w);
    let checked = false;
    w.reviewer = async () => {
      const dir = w.calls.at(-1)!.cwd!;
      const applied = await captureIo(() => main(["review", "--sweep-sandboxes", "--apply"], d));
      expect(applied.out).toContain("unrecorded=0");
      expect(existsSync(dir)).toBe(true);
      checked = true;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect((await review(d, "o/r#9")).verdict).toBe("CLEAR");
    expect(checked).toBe(true);
    expect(liveSandboxes(d.store.root).size).toBe(0);
  });

  test("a released sandbox is sweepable again while a registered one is protected", async () => {
    const { d } = setup();
    const live = join(d.store.root, "review-sandbox", "o__r_8-live");
    const leftover = join(d.store.root, "review-sandbox", "o__r_9-leftover");
    mkdirSync(live, { recursive: true });
    mkdirSync(leftover, { recursive: true });
    registerLiveSandbox(d.store.root, live);

    const dry = await captureIo(() => main(["review", "--sweep-sandboxes"], d));
    expect(dry.out).toContain("unrecorded=1");
    expect(dry.out).not.toContain(live);
    expect(existsSync(live)).toBe(true);

    unregisterLiveSandbox(d.store.root, live);
    const applied = await captureIo(() => main(["review", "--sweep-sandboxes", "--apply"], d));
    expect(applied.out).toContain("unrecorded=0");
    expect(existsSync(live)).toBe(false);
    expect(existsSync(leftover)).toBe(false);
  });

  test("a stale marker is noise: a missing sandbox or a dead owner stops protecting", async () => {
    const { d } = setup();
    const gone = join(d.store.root, "review-sandbox", "o__r_6-gone");
    const dead = join(d.store.root, "review-sandbox", "o__r_7-dead");
    const leftover = join(d.store.root, "review-sandbox", "o__r_9-leftover");
    mkdirSync(dead, { recursive: true });
    mkdirSync(leftover, { recursive: true });
    registerLiveSandbox(d.store.root, gone);
    registerLiveSandbox(d.store.root, dead, { pid: 999_999, host: HOSTNAME, startTime: null });

    const dry = await captureIo(() => main(["review", "--sweep-sandboxes"], d));
    expect(dry.code).toBe(1);
    expect(dry.out).toContain("unrecorded=2");
    expect(dry.out).toContain(dead);
    expect(dry.out).not.toContain(gone);
    expect(liveSandboxes(d.store.root).size).toBe(0);
  });

  test("cleanup failure leaves the verdict and job done, with a warning in the log", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = () => ({ code: 0, stdout: "VERDICT: BLOCK" });
    const started = await startBackgroundReview(d, "o/r#7");
    const cleanup: ReviewSandboxCleanup = { removed: false, path: "locked-sandbox", error: "EBUSY" };
    const done = await runReviewJob(d, started.job.job, { cleanupSandbox: () => cleanup });
    expect(done.state).toBe("done");
    expect(done.verdict).toBe("BLOCK");
    expect(d.store.receipt("o/r#7", head)?.verdict).toBe("BLOCK");
    expect(readFileSync(done.log, "utf8")).toContain("sandbox cleanup deferred");
  });
});
