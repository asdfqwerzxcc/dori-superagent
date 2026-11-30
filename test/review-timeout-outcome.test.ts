import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mergeGate } from "../src/gate.ts";
import { review } from "../src/review-pr.ts";
import { readRunJob } from "../src/review-run.ts";
import { startBackgroundReview } from "../src/review-start.ts";
import { runReviewJob } from "../src/review-worker.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";

const head = "a".repeat(40);
const stalled = (): Promise<{ code: number; stdout: string }> => new Promise(() => {});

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

  test("a reviewer that prints VERDICT then stalls leaves no receipt", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = (_argv, options) => {
      options?.onStdout?.("VERDICT: CLEAR\n");
      return stalled();
    };
    await expect(
      review(d, "o/r#91", undefined, { timeoutMs: 60, progressMs: 10, onProgress: () => {} }),
    ).rejects.toThrow("timed out");
    expect(d.store.receipt("o/r#91", head)).toBeUndefined();
    await expect(mergeGate(d, "o/r#91", { dryRun: true })).rejects.toThrow("no review receipt");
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
});
