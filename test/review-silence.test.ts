// The background review's silence rule: a reviewer whose output stops while its process stays alive is restarted
// once, a second silence fails the review as silent, and a verdict that arrives inside the window is left alone.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readRunJob } from "../src/review-run.ts";
import { startBackgroundReview } from "../src/review-start.ts";
import { runReviewJob } from "../src/review-worker.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";

type Deps = Parameters<typeof runReviewJob>[0];
const head = "a".repeat(40);
const stalled = (): Promise<{ code: number; stdout: string }> => new Promise(() => {});
const jobAt = (d: Deps, id: string) => readRunJob(join(d.store.root, "state", "reviews", "jobs", `${id}.json`));

function gh(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x\n+line\n" };
    return { code: 1, stdout: "" };
  };
}

/**
 * A reviewer that answers after a bounded real wait: the wait is the subject of the test, and it stays well inside
 * the silence window so a slow machine never turns a slow answer into a silent one.
 */
const answerAfter = (ms: number): Promise<void> => Bun.sleep(ms);

/** Polls the row until a later heartbeat lands, so a test never guesses how long the heartbeat interval takes. */
async function waitForHeartbeat(d: Deps, id: string, previous: number | undefined): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (jobAt(d, id)?.heartbeatAt === previous && Date.now() < deadline) await Bun.sleep(5);
}

describe("a reviewer whose output stops while its process stays alive", () => {
  test("is restarted once, and a second silence fails the job as silent", async () => {
    const { w, d, lead } = setup();
    gh(w);
    let runs = 0;
    w.reviewer = (_argv, options) => {
      runs += 1;
      options?.onStdout?.("review sandbox: no node_modules linked\n");
      return stalled();
    };
    const started = await startBackgroundReview(d, "o/r#130");
    const done = await runReviewJob(d, started.job.job, { timeoutMs: 5_000, idleMs: 60, progressMs: 10 });
    expect(runs).toBe(2);
    expect(done.state).toBe("failed");
    expect(done.failureReason).toBe("silent");
    expect(done.stopReason).toBe("stalled");
    expect(done.attempts).toBe(2);
    expect(done.error).toContain("still silent after 2 attempts");
    expect(done.error).toContain("no new output for");
    expect(readFileSync(done.log, "utf8")).toContain("restarting the reviewer once");
    expect(d.store.receipt("o/r#130", head)?.verdict).toBe("BLOCK");
    expect(jobAt(d, done.job)).toMatchObject({ state: "failed", failureReason: "silent", attempts: 2 });
    const notice = lead.received.find((message) => message.startsWith("[REVIEW o/r#130] failed"));
    expect(notice).toContain("reason silent");
    expect(notice).toContain("stopped: stalled");
  });

  test("answers on the restart: the verdict is recorded and both attempts stay on the row", async () => {
    const { w, d } = setup();
    gh(w);
    let runs = 0;
    w.reviewer = (_argv, options) => {
      runs += 1;
      if (runs === 1) {
        options?.onStdout?.("reading the diff\n");
        return stalled();
      }
      return { code: 0, stdout: "no findings\nVERDICT: CLEAR" };
    };
    const started = await startBackgroundReview(d, "o/r#131");
    const done = await runReviewJob(d, started.job.job, { timeoutMs: 5_000, idleMs: 60, progressMs: 10 });
    expect(runs).toBe(2);
    expect(done.state).toBe("done");
    expect(done.verdict).toBe("CLEAR");
    expect(done.attempts).toBe(2);
    expect(done.failureReason).toBeUndefined();
    expect(d.store.receipt("o/r#131", head)?.verdict).toBe("CLEAR");
  });

  test("a verdict that arrives inside the window is not a restart", async () => {
    const { w, d } = setup();
    gh(w);
    let runs = 0;
    w.reviewer = async (_argv, options) => {
      runs += 1;
      options?.onStdout?.("reading the diff\n");
      await answerAfter(100);
      return { code: 0, stdout: "reading the diff\nVERDICT: CLEAR" };
    };
    const started = await startBackgroundReview(d, "o/r#132");
    const done = await runReviewJob(d, started.job.job, { timeoutMs: 10_000, idleMs: 1_000, progressMs: 10 });
    expect(runs).toBe(1);
    expect(done.state).toBe("done");
    expect(done.attempts).toBeUndefined();
    expect(d.store.receipt("o/r#132", head)?.verdict).toBe("CLEAR");
  });

  test("the row's byte count and last-growth time stop while the reviewer is silent", async () => {
    const { w, d } = setup();
    gh(w);
    let sawFirst: () => void = () => {};
    const firstOutput = new Promise<void>((resolve) => {
      sawFirst = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    w.reviewer = async (_argv, options) => {
      options?.onStdout?.("review sandbox: no node_modules linked\n");
      sawFirst();
      await gate;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    const started = await startBackgroundReview(d, "o/r#133");
    const running = runReviewJob(d, started.job.job, { timeoutMs: 30_000, idleMs: 60_000, progressMs: 5 });
    await firstOutput;
    const first = jobAt(d, started.job.job);
    expect(first?.bytes).toBeGreaterThan(0);
    expect(first?.lastOutputAt).toBeDefined();
    w.clock += 60_000;
    await waitForHeartbeat(d, started.job.job, first?.heartbeatAt);
    const silent = jobAt(d, started.job.job);
    expect(silent?.heartbeatAt).not.toBe(first?.heartbeatAt);
    expect(silent?.bytes).toBe(first?.bytes);
    expect(silent?.lastOutputAt).toBe(first?.lastOutputAt);
    release();
    expect((await running).state).toBe("done");
  });
});
