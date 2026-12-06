import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { readRunJob, reviewVerdictPath, runPath, writeRunJob } from "../src/review-run.ts";
import { drainReviewRuns } from "../src/review-drain.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";

const pr = "o/r#7";
const head = "a".repeat(40);

function sessionRow(d: ReturnType<typeof setup>["d"], job: string) {
  const verdictPath = reviewVerdictPath(d.store.root, job);
  writeRunJob(d.store.root, { job, pr, state: "starting", startedAt: d.now(), log: "", sha: head, session: "w12:p16", verdictPath });
  return verdictPath;
}

function fakeHead(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    return { code: 1, stdout: "" };
  };
}

describe("a session reviewer's verdict is harvested by duty", () => {
  test("the verdict file becomes the receipt and the job row is done, with no lead in the loop", async () => {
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
});
