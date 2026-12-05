import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { execReview, reviewIdleFromEnv, reviewTimeoutFromEnv } from "../src/review-exec.ts";
import { readRunJob } from "../src/review-run.ts";
import { startBackgroundReview } from "../src/review-start.ts";
import { runReviewJob } from "../src/review-worker.ts";
import { REVIEW_CEILING } from "../src/worker-limits.ts";
import type { Exec, ExecResult } from "../src/runtime/exec.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const head = "a".repeat(40);
const CEILING_MS = REVIEW_CEILING.wallMinutes * 60_000;
const never = (): Promise<never> => new Promise(() => {});
const quiet = { label: "reviewer", progressMs: 10, onProgress: () => {} };

function emittingReviewer(everyMs: number | undefined, chunk = "working "): Exec {
  return (_cmd, _argv, options) => {
    let finish: (result: ExecResult) => void = () => {};
    const settled = new Promise<ExecResult>((resolve) => {
      finish = resolve;
    });
    const beat =
      everyMs === undefined
        ? undefined
        : setInterval(() => {
            options?.onStdout?.(chunk);
          }, everyMs);
    beat?.unref?.();
    options?.onSpawn?.({
      kill: () => {
        if (beat !== undefined) clearInterval(beat);
        finish({ code: 143, stdout: "", stderr: "terminated" });
      },
    });
    return settled;
  };
}

function gh(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x\n+line\n" };
    return { code: 1, stdout: "" };
  };
}

describe("the reviewer's deadline is the review ceiling", () => {
  test("the default deadline is REVIEW_CEILING.wallMinutes, not a second 600 s constant", () => {
    expect(reviewTimeoutFromEnv({})).toBe(CEILING_MS);
    expect(CEILING_MS).toBe(7_200_000);
  });

  test("DORI_REVIEW_TIMEOUT_MS overrides the ceiling, and a bad value falls back to it", () => {
    expect(reviewTimeoutFromEnv({ DORI_REVIEW_TIMEOUT_MS: "120000" })).toBe(120_000);
    for (const bad of ["0", "-5", "abc", "", "  "]) {
      expect(reviewTimeoutFromEnv({ DORI_REVIEW_TIMEOUT_MS: bad })).toBe(CEILING_MS);
    }
  });

  test("DORI_REVIEW_IDLE_MS overrides the idle guard, and a bad value falls back to 30 minutes", () => {
    expect(reviewIdleFromEnv({ DORI_REVIEW_IDLE_MS: "45000" })).toBe(45_000);
    for (const bad of ["0", "-1", "idle", ""]) {
      expect(reviewIdleFromEnv({ DORI_REVIEW_IDLE_MS: bad })).toBe(30 * 60_000);
    }
  });
});

describe("a silent reviewer is stalled, a working one times out", () => {
  test("no output for longer than the idle guard stops as stalled", async () => {
    const out = await execReview(emittingReviewer(undefined), "reviewer", [], undefined, {
      timeoutMs: 5_000,
      idleMs: 80,
      ...quiet,
    });
    if (out.kind !== "timeout") throw new Error("expected a stop");
    expect(out.stopReason).toBe("stalled");
    expect(out.bytes).toBe(0);
    expect(out.lastOutputAgeMs).toBeGreaterThanOrEqual(80);
  });

  test("a reviewer that keeps emitting bytes stops as timeout at the total deadline", async () => {
    const out = await execReview(emittingReviewer(15), "reviewer", [], undefined, {
      timeoutMs: 250,
      idleMs: 5_000,
      ...quiet,
    });
    if (out.kind !== "timeout") throw new Error("expected a stop");
    expect(out.stopReason).toBe("timeout");
    expect(out.bytes).toBeGreaterThan(0);
  });
});

describe("the background row records which stop happened", () => {
  test("a stalled job records stopReason, the deadline and the zero-output wording", async () => {
    const { w, d, lead } = setup();
    gh(w);
    w.reviewer = () => never();
    const started = await startBackgroundReview(d, "o/r#120");
    const done = await runReviewJob(d, started.job.job, { timeoutMs: 5_000, idleMs: 80, progressMs: 10 });
    expect(done.state).toBe("failed");
    expect(done.stopReason).toBe("stalled");
    expect(done.error).toContain("no output at all (0 B) — treat as unverified");
    const row = readRunJob(join(d.store.root, "state", "reviews", "jobs", `${done.job}.json`));
    expect(row).toMatchObject({ stopReason: "stalled", deadlineMs: 5_000, bytes: 0 });
    expect(row?.deadlineAt).toBeGreaterThan(0);
    expect(d.store.receipt("o/r#120", head)?.verdict).toBe("BLOCK");
    expect(d.store.receipt("o/r#120", head)?.summary).toContain("Unverified");
    expect(d.store.receipt("o/r#120", head)?.summary).toContain("stalled");
    const notice = lead.received.find((message) => message.startsWith("[REVIEW o/r#120] failed"));
    expect(notice).toContain("stopped: stalled");
    expect(notice).toContain("no output at all (0 B) — treat as unverified");
    expect(readFileSync(done.log, "utf8")).toContain("review stopped: stalled");
    expect(readFileSync(done.log, "utf8")).toContain("no output at all (0 B) — treat as unverified");
    const listed = await captureIo(() => main(["review", "--list"], d));
    expect(listed.out).toContain("stop=stalled");
    expect(listed.out).toContain("deadline=5s");
  });

  test("a working-to-the-end job records stopReason timeout, not stalled", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = (_argv, options) => {
      const beat = setInterval(() => options?.onStdout?.("working "), 15);
      beat.unref?.();
      return new Promise(() => {});
    };
    const started = await startBackgroundReview(d, "o/r#121");
    const done = await runReviewJob(d, started.job.job, { timeoutMs: 200, idleMs: 5_000, progressMs: 10 });
    expect(done.state).toBe("failed");
    expect(done.stopReason).toBe("timeout");
    expect(done.bytes).toBeGreaterThan(0);
    expect(done.error).not.toContain("no output at all");
    const row = readRunJob(join(d.store.root, "state", "reviews", "jobs", `${done.job}.json`));
    expect(row?.stopReason).toBe("timeout");
    expect(readFileSync(done.log, "utf8")).toContain("still running after");
  });

  test("a completed job records stopReason verdict and the ceiling as its deadline", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = () => ({ code: 0, stdout: "VERDICT: CLEAR" });
    const started = await startBackgroundReview(d, "o/r#122");
    const done = await runReviewJob(d, started.job.job);
    expect(done.state).toBe("done");
    expect(done.stopReason).toBe("verdict");
    expect(done.deadlineMs).toBe(CEILING_MS);
    expect(done.deadlineAt).toBeGreaterThanOrEqual(d.now());
  });
});
