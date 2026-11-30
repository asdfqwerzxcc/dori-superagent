import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { mergeGate } from "../src/gate.ts";
import { review } from "../src/review-pr.ts";
import { readRunJob } from "../src/review-run.ts";
import { startBackgroundReview } from "../src/review-start.ts";
import { runReviewJob } from "../src/review-worker.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const head = "a".repeat(40);
const largeDiff = `diff --git a/big b/big\n${Array.from({ length: 8000 }, (_, i) => `+row ${i} of a large diff`).join("\n")}\n`;
const stalled = (): Promise<{ code: number; stdout: string }> => new Promise(() => {});

function gh(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: largeDiff };
    return { code: 1, stdout: "" };
  };
}

const diagnostics = (root: string, pattern: RegExp): string[] =>
  readdirSync(join(root, "receipts")).filter((name) => pattern.test(name));

describe("a large diff is reviewed or fails within the deadline", () => {
  test("the whole large diff reaches the reviewer, and its answer becomes the receipt", async () => {
    const { w, d } = setup();
    gh(w);
    let seen = "";
    w.reviewer = (_argv, options) => {
      seen = options?.stdin ?? "";
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    const result = await review(d, "o/r#80");
    expect(result.verdict).toBe("CLEAR");
    expect(seen.length).toBeGreaterThan(200_000);
    expect(seen).toContain("row 7999 of a large diff");
    expect(d.store.receipt("o/r#80", head)?.verdict).toBe("CLEAR");
  });

  test("a stalled reviewer reports progress, then fails at the deadline with no receipt", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = (_argv, options) => {
      options?.onStdout?.("analyzing the large diff\n");
      return stalled();
    };
    const progress: string[] = [];
    const started = Date.now();
    await expect(
      review(d, "o/r#81", undefined, {
        timeoutMs: 80,
        progressMs: 10,
        onProgress: (line) => progress.push(line),
      }),
    ).rejects.toThrow("timed out: deadline");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.join("\n")).toContain("review o/r#81 at aaaaaaaaaaaa still running after");
    expect(progress.join("\n")).toContain("(25 B captured); timeout in");
    expect(d.store.receipt("o/r#81", head)).toBeUndefined();
    await expect(mergeGate(d, "o/r#81", { dryRun: true })).rejects.toThrow("no review receipt");
    expect(w.calls.filter((call) => call.cmd === "omo")).toHaveLength(1);
    const timeoutDiagnostics = diagnostics(d.store.root, /\.timeout\.txt$/);
    expect(timeoutDiagnostics).toHaveLength(1);
    expect(readFileSync(join(d.store.root, "receipts", timeoutDiagnostics[0]!), "utf8").trim()).toBe(
      "analyzing the large diff",
    );
  });

  test("the background worker records the stalled reviewer as failed and keeps the progress line", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = stalled;
    const started = await startBackgroundReview(d, "o/r#82");
    const done = await runReviewJob(d, started.job.job, { timeoutMs: 60, progressMs: 10 });
    expect(done.state).toBe("failed");
    expect(done.error).toContain("timed out");
    expect(done.lastLine).toContain("still running after");
    expect(readFileSync(done.log, "utf8")).toContain("still running after");
    expect(d.store.receipt("o/r#82", head)).toBeUndefined();
    expect(readRunJob(join(d.store.root, "state", "reviews", "jobs", `${done.job}.json`))?.state).toBe("failed");
  });

  test("dori review --job exits non-zero with the reason when the reviewer stalls", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = stalled;
    const started = await startBackgroundReview(d, "o/r#83");
    const previous = process.env["DORI_REVIEW_TIMEOUT_MS"];
    process.env["DORI_REVIEW_TIMEOUT_MS"] = "60";
    try {
      const run = await captureIo(() => main(["review", "o/r#83", "--job", started.job.job], d));
      expect(run.code).toBe(1);
      expect(run.out).toContain(`REVIEW o/r#83 failed error=reviewer timed out`);
    } finally {
      if (previous === undefined) delete process.env["DORI_REVIEW_TIMEOUT_MS"];
      else process.env["DORI_REVIEW_TIMEOUT_MS"] = previous;
    }
  });
});
