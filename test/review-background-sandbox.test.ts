import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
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
  test("review --sweep-sandboxes removes recorded orphan directories", async () => {
    const { d } = setup();
    cleanupReviewSandbox(d.store.root, join(d.store.root, "missing-sandbox"), "job-1", {
      maxAttempts: 1,
      remove: () => {
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      },
    });
    const result = await captureIo(() => main(["review", "--sweep-sandboxes"], d));
    expect(result.code).toBe(0);
    expect(result.out).toContain("REVIEW_SANDBOX_SWEEP attempted=1 removed=1 remaining=0");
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
