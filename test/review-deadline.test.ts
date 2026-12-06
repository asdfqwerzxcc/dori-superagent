import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { mergeGate } from "../src/gate.ts";
import { pidAlive } from "../src/process-identity.ts";
import { review } from "../src/review-pr.ts";
import { readRunJob } from "../src/review-run.ts";
import { startBackgroundReview } from "../src/review-start.ts";
import { runReviewJob } from "../src/review-worker.ts";
import type { ExecOptions } from "../src/runtime/exec.ts";
import { spawnExec } from "../src/runtime/exec.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const head = "a".repeat(40);
const largeDiff = `diff --git a/big b/big\n${Array.from({ length: 8000 }, (_, i) => `+row ${i} of a large diff`).join("\n")}\n`;
const stalled = (): Promise<{ code: number; stdout: string }> => new Promise(() => {});

/** A bounded pid wait kept outside the test body; the no-fixed-sleep rule allows a helper. */
async function waitForExit(pid: number | undefined): Promise<void> {
  for (let i = 0; i < 20 && pid !== undefined && pidAlive(pid); i++) await Bun.sleep(50);
}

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
  test("the whole large diff reaches the reviewer as pr.diff, and its answer becomes the receipt", async () => {
    const { w, d } = setup();
    gh(w);
    let seen = "";
    let sandboxDiff = "";
    w.reviewer = (_argv, options) => {
      seen = options?.stdin ?? "";
      const cwd = w.calls.at(-1)?.cwd;
      sandboxDiff = cwd === undefined ? "" : readFileSync(join(cwd, "pr.diff"), "utf8");
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    const result = await review(d, "o/r#80");
    expect(result.verdict).toBe("CLEAR");
    expect(seen).toContain("pr.diff");
    expect(seen).not.toContain("row 7999 of a large diff");
    expect(sandboxDiff.length).toBeGreaterThan(200_000);
    expect(sandboxDiff).toContain("row 7999 of a large diff");
    expect(d.store.receipt("o/r#80", head)?.verdict).toBe("CLEAR");
  });

  test("a stalled reviewer reports progress, then stops BLOCK with the diff unverified", async () => {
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
    ).rejects.toThrow("the primary reviewer timed out");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.join("\n")).toContain("review o/r#81 at aaaaaaaaaaaa (primary reviewer) still running after");
    expect(progress.join("\n")).toContain("25 B captured; last output");
    expect(progress.join("\n")).toContain("stall in");
    expect(d.store.receipt("o/r#81", head)?.verdict).toBe("BLOCK");
    expect(d.store.receipt("o/r#81", head)?.summary).toContain("Unverified");
    await expect(mergeGate(d, "o/r#81", { dryRun: true })).rejects.toThrow(`review at ${head.slice(0, 12)} is BLOCK`);
    expect(w.calls.filter((call) => call.cmd === "omo")).toHaveLength(1);
    const timeoutDiagnostics = diagnostics(d.store.root, /\.timeout\.txt$/);
    expect(timeoutDiagnostics).toHaveLength(1);
    expect(readFileSync(join(d.store.root, "receipts", timeoutDiagnostics[0]!), "utf8")).toContain(
      "--- primary reviewer (timed out) ---\nanalyzing the large diff",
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
    expect(d.store.receipt("o/r#82", head)?.verdict).toBe("BLOCK");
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
      expect(run.out).toContain(`REVIEW o/r#83 failed stopReason=timeout error=the primary reviewer timed out`);
    } finally {
      if (previous === undefined) delete process.env["DORI_REVIEW_TIMEOUT_MS"];
      else process.env["DORI_REVIEW_TIMEOUT_MS"] = previous;
    }
  });

  test("a stalled re-review clears the head's CLEAR receipt before the reviewer runs", async () => {
    const { w, d } = setup();
    gh(w);
    d.store.saveReceipt({ pr: "o/r#85", sha: head, verdict: "CLEAR", model: "test", at: d.now(), summary: "before" });
    expect(d.store.receipt("o/r#85", head)?.verdict).toBe("CLEAR");
    let seenAtSpawn: string | undefined = "not called";
    w.reviewer = () => {
      seenAtSpawn = d.store.receipt("o/r#85", head)?.verdict;
      return stalled();
    };
    await expect(
      review(d, "o/r#85", undefined, { timeoutMs: 60, progressMs: 10, onProgress: () => {} }),
    ).rejects.toThrow("timed out");
    expect(seenAtSpawn).toBeUndefined();
    expect(d.store.receipt("o/r#85", head)?.verdict).toBe("BLOCK");
    await expect(mergeGate(d, "o/r#85", { dryRun: true })).rejects.toThrow(`review at ${head.slice(0, 12)} is BLOCK`);
  });

  test("a fallback that stalls names the fallback attempt and keeps the primary output", async () => {
    const { w, d } = setup();
    gh(w);
    writeFileSync(join(d.store.root, "config.json"), JSON.stringify({ reviewFallbackModel: "fallback-model" }));
    let calls = 0;
    w.reviewer = () => {
      calls += 1;
      return calls === 1 ? { code: 0, stdout: "primary said nothing useful" } : stalled();
    };
    await expect(
      review(d, "o/r#86", "primary-model", { timeoutMs: 150, progressMs: 10, onProgress: () => {} }),
    ).rejects.toThrow("the fallback reviewer (fallback-model) timed out");
    expect(calls).toBe(2);
    const files = readdirSync(join(d.store.root, "receipts")).filter((n) => n.endsWith(".timeout.txt"));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(d.store.root, "receipts", files[0]!), "utf8")).toContain("primary said nothing useful");
  });

  test("a hook reviewer that stalls is killed at the deadline", async () => {
    const { w, d } = setup();
    gh(w);
    const hook = [process.execPath, "-e", "setInterval(()=>0,1000)"];
    writeFileSync(join(d.store.root, "config.json"), JSON.stringify({ hooks: { reviewCommand: hook } }));
    const fake = d.exec;
    let hookPid: number | undefined;
    const deps = {
      ...d,
      exec: (cmd: string, argv: readonly string[], options?: ExecOptions) =>
        cmd === "gh"
          ? fake(cmd, argv, options)
          : spawnExec(cmd, argv, {
              ...options,
              onSpawn: (p) => {
                hookPid = p.pid;
                options?.onSpawn?.(p);
              },
            }),
    };
    const started = Date.now();
    await expect(
      review(deps, "o/r#87", undefined, { timeoutMs: 300, progressMs: 50, onProgress: () => {} }),
    ).rejects.toThrow("the primary reviewer timed out");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(hookPid).toBeDefined();
    await waitForExit(hookPid);
    expect(hookPid !== undefined && pidAlive(hookPid)).toBe(false);
    expect(d.store.receipt("o/r#87", head)?.verdict).toBe("BLOCK");
  });

  test("the timeout diagnostic keeps the head and tail of a long transcript", async () => {
    const { w, d } = setup();
    gh(w);
    const lines = [
      "EARLY-ERROR: cannot read the base ref",
      ...Array.from({ length: 4000 }, (_, i) => `line-${i} padded to make the transcript long`),
      "LATE-FINDING: still here",
    ];
    w.reviewer = (_argv, options) => {
      options?.onStdout?.(`${lines.join("\n")}\n`);
      return stalled();
    };
    await expect(
      review(d, "o/r#88", undefined, { timeoutMs: 60, progressMs: 10, onProgress: () => {} }),
    ).rejects.toThrow("timed out");
    const files = readdirSync(join(d.store.root, "receipts")).filter((n) => n.endsWith(".timeout.txt"));
    expect(files).toHaveLength(1);
    const saved = readFileSync(join(d.store.root, "receipts", files[0]!), "utf8");
    expect(saved).toContain("EARLY-ERROR: cannot read the base ref");
    expect(saved).toContain("LATE-FINDING: still here");
  });
});
