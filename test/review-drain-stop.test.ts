import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import { HOSTNAME, pidAlive, processStartTime } from "../src/process-identity.ts";
import { readRunJob } from "../src/review-run.ts";
import { startBackgroundReview } from "../src/review-start.ts";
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

const deadWorkerPid = async (): Promise<number> => {
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  const pid = dead.pid;
  if (pid === undefined) throw new Error("dead worker has no pid");
  await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
  return pid;
};

const liveReviewer = (): ReturnType<typeof spawn> =>
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    windowsHide: true,
    detached: true,
  });

describe("a stopping review's reviewer", () => {
  test("the drain retries the kill and settles the row once the reviewer is gone", async () => {
    const { w, d } = setup();
    gh(w);
    const started = await startBackgroundReview(d, "o/r#97");
    const reviewer = liveReviewer();
    const reviewerPid = reviewer.pid;
    if (reviewerPid === undefined) throw new Error("reviewer has no pid");
    const reviewerStartTime = await startTimeOf(reviewerPid);
    try {
      const deadPid = await deadWorkerPid();
      const rowPath = join(d.store.root, "state", "reviews", "jobs", `${started.job.job}.json`);
      writeFileSync(
        rowPath,
        JSON.stringify({
          ...started.job,
          state: "stopping",
          workerPid: deadPid,
          host: HOSTNAME,
          startTime: null,
          reviewerPid,
          reviewerStartTime,
          error: "the primary reviewer timed out; the kill failed, so it may still be running",
        }),
      );
      const events = await dutyTick(d);
      expect(events.some((event) => event.action === "review-failed")).toBe(true);
      await waitForExit(reviewerPid);
      expect(pidAlive(reviewerPid)).toBe(false);
      expect(readRunJob(rowPath)?.state).toBe("failed");
    } finally {
      reviewer.kill();
    }
  });

  test("a reviewer whose start time was never recorded is still killed", async () => {
    const { w, d } = setup();
    gh(w);
    const started = await startBackgroundReview(d, "o/r#98");
    const reviewer = liveReviewer();
    const reviewerPid = reviewer.pid;
    if (reviewerPid === undefined) throw new Error("reviewer has no pid");
    try {
      const deadPid = await deadWorkerPid();
      const rowPath = join(d.store.root, "state", "reviews", "jobs", `${started.job.job}.json`);
      writeFileSync(
        rowPath,
        JSON.stringify({
          ...started.job,
          state: "stopping",
          workerPid: deadPid,
          host: HOSTNAME,
          startTime: null,
          reviewerPid,
          error: "the primary reviewer timed out; the kill failed, so it may still be running",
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
});
