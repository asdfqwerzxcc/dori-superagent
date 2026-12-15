// The background review's collector: a reviewer that ends its turn without a verdict is restarted once, and a second
// silence is a failed review, never a pass.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { startBackgroundReview } from "../src/review-start.ts";
import { runReviewJob } from "../src/review-worker.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";

const head = "a".repeat(40);

function gh(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x\n+line\n" };
    return { code: 1, stdout: "" };
  };
}

describe("a reviewer that ends its turn without a verdict", () => {
  test("is restarted once, and a second silence fails the review with no receipt", async () => {
    const { w, d } = setup();
    gh(w);
    let runs = 0;
    w.reviewer = () => {
      runs += 1;
      return { code: 0, stdout: "## Checklist\n- diff read\n- typecheck run" };
    };
    const started = await startBackgroundReview(d, "o/r#7");
    const done = await runReviewJob(d, started.job.job);
    expect(runs).toBe(2);
    expect(done.state).toBe("failed");
    expect(done.attempts).toBe(2);
    expect(done.error).toContain("no verdict after 2 attempts");
    expect(done.error).toContain("no VERDICT line");
    expect(done.failureReason).toBe("noverdict");
    expect(d.store.receipt("o/r#7", head)).toBeUndefined();
    expect(readFileSync(done.log, "utf8")).toContain("restarting the reviewer once");
  });

  test("answers on the restart: the verdict is recorded and both attempts stay on the row", async () => {
    const { w, d } = setup();
    gh(w);
    let runs = 0;
    w.reviewer = () => {
      runs += 1;
      return runs === 1
        ? { code: 0, stdout: "## Checklist\n- diff read" }
        : { code: 0, stdout: "no findings\nVERDICT: CLEAR" };
    };
    const started = await startBackgroundReview(d, "o/r#8");
    const done = await runReviewJob(d, started.job.job);
    expect(runs).toBe(2);
    expect(done.state).toBe("done");
    expect(done.verdict).toBe("CLEAR");
    expect(done.attempts).toBe(2);
    expect(d.store.receipt("o/r#8", head)!.verdict).toBe("CLEAR");
  });

  test("a reviewer that exits non-zero is a provider failure, not restarted", async () => {
    const { w, d } = setup();
    gh(w);
    let runs = 0;
    w.reviewer = () => {
      runs += 1;
      return { code: 9, stdout: "provider unavailable" };
    };
    const started = await startBackgroundReview(d, "o/r#9");
    const done = await runReviewJob(d, started.job.job);
    expect(runs).toBe(1);
    expect(done.state).toBe("failed");
    expect(done.error).toContain("reviewer exited 9");
    expect(done.failureReason).toBe("exit");
    expect(done.attempts).toBeUndefined();
  });
});
