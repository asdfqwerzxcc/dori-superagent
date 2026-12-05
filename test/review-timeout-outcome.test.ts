import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { dutyTick } from "../src/duty.ts";
import { mergeGate } from "../src/gate.ts";
import { HOSTNAME, pidAlive, processStartTime } from "../src/process-identity.ts";
import { review } from "../src/review-pr.ts";
import { readRunJob } from "../src/review-run.ts";
import { startBackgroundReview } from "../src/review-start.ts";
import { runReviewJob } from "../src/review-worker.ts";
import { spawnExec, type ExecOptions } from "../src/runtime/exec.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const head = "a".repeat(40);
const stalled = (): Promise<{ code: number; stdout: string }> => new Promise(() => {});

/** Bounded pid waits kept outside the test body; the no-fixed-sleep rule allows helpers. */
async function waitForExit(pid: number | undefined): Promise<void> {
  for (let i = 0; i < 40 && pid !== undefined && pidAlive(pid); i++) await Bun.sleep(50);
}

async function startTimeOf(pid: number): Promise<number | null> {
  for (let i = 0; i < 20; i++) {
    const started = processStartTime(pid);
    if (started !== null) return started;
    await Bun.sleep(10);
  }
  return processStartTime(pid);
}

function gh(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x\n+line\n" };
    return { code: 1, stdout: "" };
  };
}

const transcripts = (root: string): string[] =>
  readdirSync(join(root, "receipts")).filter((name) => name.endsWith(".timeout.txt"));

describe("timeout outcomes", () => {
  test("the reviewer runs in its own process group so its tree can be killed", async () => {
    const { w, d } = setup();
    gh(w);
    let group: boolean | undefined;
    w.reviewer = (_argv, options) => {
      group = options?.group;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    await review(d, "o/r#90");
    expect(group).toBe(true);
  });

  test("a reviewer that prints VERDICT then stalls records BLOCK, never CLEAR", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = (_argv, options) => {
      options?.onStdout?.("VERDICT: CLEAR\n");
      return stalled();
    };
    await expect(
      review(d, "o/r#91", undefined, { timeoutMs: 60, progressMs: 10, onProgress: () => {} }),
    ).rejects.toThrow("timed out");
    expect(d.store.receipt("o/r#91", head)?.verdict).toBe("BLOCK");
    await expect(mergeGate(d, "o/r#91", { dryRun: true })).rejects.toThrow(`review at ${head.slice(0, 12)} is BLOCK`);
    const files = transcripts(d.store.root);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(d.store.root, "receipts", files[0]!), "utf8")).toContain("VERDICT: CLEAR");
  });

  test("a background timeout row and notice keep the diagnostic path", async () => {
    const { w, d, lead } = setup();
    gh(w);
    w.reviewer = (_argv, options) => {
      options?.onStdout?.("partial output\n");
      return stalled();
    };
    const started = await startBackgroundReview(d, "o/r#92");
    const done = await runReviewJob(d, started.job.job, { timeoutMs: 60, progressMs: 10 });
    expect(done.state).toBe("failed");
    const diagnostic = done.diagnostic;
    expect(diagnostic).toBeDefined();
    expect(diagnostic!).toMatch(/\.timeout\.txt$/);
    const row = readRunJob(join(d.store.root, "state", "reviews", "jobs", `${done.job}.json`));
    expect(row?.diagnostic).toBe(diagnostic);
    const notice = lead.received.find((message) => message.startsWith("[REVIEW o/r#92] failed"));
    expect(notice).toContain(diagnostic!);
    expect(readFileSync(diagnostic!, "utf8")).toContain("partial output");
  });

  test("a stalled reviewer that printed output keeps the progress line in the row", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = (_argv, options) => {
      options?.onStdout?.("analyzing the diff\n");
      return stalled();
    };
    const started = await startBackgroundReview(d, "o/r#93");
    const done = await runReviewJob(d, started.job.job, { timeoutMs: 80, progressMs: 10 });
    expect(done.state).toBe("failed");
    expect(done.lastLine).toContain("still running after");
    expect(readFileSync(done.log, "utf8")).toContain("analyzing the diff");
  });

  test("a dead worker's drain kills the recorded reviewer", async () => {
    const { w, d } = setup();
    gh(w);
    const started = await startBackgroundReview(d, "o/r#94");
    const reviewer = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
      windowsHide: true,
      detached: true,
    });
    const reviewerPid = reviewer.pid;
    if (reviewerPid === undefined) throw new Error("reviewer has no pid");
    const reviewerStartTime = await startTimeOf(reviewerPid);
    try {
      const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
      const deadPid = dead.pid;
      if (deadPid === undefined) throw new Error("dead worker has no pid");
      await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
      const rowPath = join(d.store.root, "state", "reviews", "jobs", `${started.job.job}.json`);
      writeFileSync(
        rowPath,
        JSON.stringify({
          ...started.job,
          state: "running",
          workerPid: deadPid,
          host: HOSTNAME,
          startTime: null,
          reviewerPid,
          reviewerStartTime,
        }),
      );
      const events = await dutyTick(d);
      expect(events.some((event) => event.action === "review-failed")).toBe(true);
      await waitForExit(reviewerPid);
      expect(pidAlive(reviewerPid)).toBe(false);
    } finally {
      reviewer.kill();
    }
  });

  test("dori review --job names the timeout transcript", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = (_argv, options) => {
      options?.onStdout?.("partial\n");
      return stalled();
    };
    const started = await startBackgroundReview(d, "o/r#95");
    const previous = process.env["DORI_REVIEW_TIMEOUT_MS"];
    process.env["DORI_REVIEW_TIMEOUT_MS"] = "60";
    try {
      const run = await captureIo(() => main(["review", "o/r#95", "--job", started.job.job], d));
      expect(run.code).toBe(1);
      expect(run.out).toContain("transcript=");
      expect(run.out).toMatch(/\.timeout\.txt/);
    } finally {
      if (previous === undefined) delete process.env["DORI_REVIEW_TIMEOUT_MS"];
      else process.env["DORI_REVIEW_TIMEOUT_MS"] = previous;
    }
  });

  test("the worker records the spawned reviewer pid and start time", async () => {
    const { w, d } = setup();
    gh(w);
    writeFileSync(
      join(d.store.root, "config.json"),
      JSON.stringify({ hooks: { reviewCommand: [process.execPath, "-e", "setTimeout(() => {}, 60000)"] } }),
    );
    const fake = d.exec;
    const deps = {
      ...d,
      exec: (cmd: string, argv: readonly string[], options?: ExecOptions) =>
        cmd === "gh" ? fake(cmd, argv, options) : spawnExec(cmd, argv, options),
    };
    const started = await startBackgroundReview(deps, "o/r#96");
    const done = await runReviewJob(deps, started.job.job, { timeoutMs: 300, progressMs: 50 });
    expect(done.state).toBe("failed");
    expect(done.reviewerPid).toBeDefined();
    expect(typeof done.reviewerStartTime).toBe("number");
    await waitForExit(done.reviewerPid);
    expect(pidAlive(done.reviewerPid!)).toBe(false);
  });
});
