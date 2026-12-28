// The `dori review` command: one fresh reviewer for a PR (`owner/repo#N`) or a lane (`<key>` or `--lane <key>`),
// plus the non-default background PR review flags and sandbox maintenance.

import { one, type Args } from "./cli-args.ts";
import { isPrId } from "./gate.ts";
import type { Deps } from "./harness.ts";
import { loadReviewSettings } from "./hooks.ts";
import { Refusal } from "./refusal.ts";
import { reviewRunLines } from "./review-drain.ts";
import { reviewLane } from "./review-lane.ts";
import { review } from "./review-pr.ts";
import { readRunJob, runPath } from "./review-run.ts";
import { cleanupReviewSandbox, sweepReviewSandboxOrphans, unrecordedSandboxes } from "./review-sandbox.ts";
import { startBackgroundReview } from "./review-start.ts";
import { runReviewJob } from "./review-worker.ts";

const REMOVED_ATTEST_FLAGS = ["verdict", "reviewer", "evidence", "summary"] as const;
const looksLikePr = (s: string): boolean => s.includes("/") || s.includes("#");

export async function runReviewCommand(d: Deps, a: Args, x: string | undefined): Promise<number> {
  const laneFlag = one(a, "lane");
  if (a.flags.has("attest") || REMOVED_ATTEST_FLAGS.some((flag) => a.flags.has(flag)))
    throw new Refusal("--attest was removed: dori review <key> runs the reviewer and records the lane receipt itself");
  if (a.flags.has("legacy-kill"))
    throw new Refusal("--legacy-kill was removed: dori review <key> always runs a fresh reviewer and owns the receipt");
  if (a.flags.has("sweep-sandboxes")) {
    if (x !== undefined || laneFlag !== undefined) throw new Refusal("--sweep-sandboxes takes no PR or lane");
    const apply = a.flags.has("apply");
    const result = sweepReviewSandboxOrphans(d.store.root, { dryRun: !apply });
    const leftovers = unrecordedSandboxes(d.store.root);
    let unrecordedRemoved = 0;
    for (const path of leftovers) {
      console.log(`REVIEW_SANDBOX_UNRECORDED ${path}`);
      if (apply && cleanupReviewSandbox(d.store.root, path, "sweep").removed) unrecordedRemoved++;
    }
    const unrecorded = leftovers.length - unrecordedRemoved;
    console.log(
      `REVIEW_SANDBOX_SWEEP attempted=${result.attempted} removed=${result.removed} remaining=${result.remaining}` +
        ` unrecorded=${unrecorded}${apply ? "" : " dry-run"}`,
    );
    return result.remaining === 0 && unrecorded === 0 ? 0 : 1;
  }
  const jobId = one(a, "job");
  if (jobId !== undefined) {
    if (a.flags.has("background")) throw new Refusal("give --job or --background, not both");
    if (laneFlag !== undefined || (x !== undefined && !looksLikePr(x)))
      throw new Refusal("--job only runs a background PR review worker");
    if (x !== undefined) {
      const record = readRunJob(runPath(d.store.root, jobId));
      if (record !== undefined && record.pr !== x) throw new Refusal(`job ${jobId} reviews ${record.pr}, not ${x}`);
    }
    const job = await runReviewJob(d, jobId);
    console.log(
      `REVIEW ${job.pr} ${job.state}${job.verdict === undefined ? "" : ` verdict=${job.verdict}`}` +
        `${job.stopReason === undefined ? "" : ` stopReason=${job.stopReason}`}` +
        `${job.failureReason === undefined ? "" : ` reason=${job.failureReason}`}` +
        `${job.error === undefined ? "" : ` error=${job.error}`}` +
        `${job.previousError === undefined ? "" : ` previous=${job.previousError}`}` +
        `${job.diagnostic === undefined ? "" : ` transcript=${job.diagnostic}`}`,
    );
    return job.state === "done" && job.verdict === "CLEAR" ? 0 : 1;
  }
  if (a.flags.has("list")) {
    const lines = reviewRunLines(d, true);
    for (const line of lines) console.log(line);
    if (lines.length === 0) console.log("REVIEWS none");
    return 0;
  }
  if (a.flags.has("background")) {
    if (laneFlag !== undefined) throw new Refusal("--background starts a PR review; give a PR, not --lane");
    if (x !== undefined && !looksLikePr(x))
      throw new Refusal("--background starts a PR review; give a PR, not a lane key");
    const pr = x;
    if (pr === undefined) throw new Refusal("missing PR");
    if (!isPrId(pr)) throw new Refusal(`PR must look like owner/repo#123, got ${pr}`);
    const started = await startBackgroundReview(d, pr, {
      model: one(a, "model"),
      restart: a.flags.has("restart"),
    });
    const { job } = started;
    const where = job.session === undefined ? "" : ` session=${job.session}`;
    const state = started.existing ? "REVIEW_RUNNING" : started.restarted ? "REVIEW_RESTARTED" : "REVIEW_STARTED";
    console.log(`${state} ${job.pr} job=${job.job}${where} log=${job.log}`);
    return 0;
  }
  if (laneFlag !== undefined && x !== undefined) throw new Refusal("give a PR or lane key, not both");
  const laneKey = laneFlag ?? (x !== undefined && !looksLikePr(x) ? x : undefined);
  if (laneKey !== undefined) {
    if (a.flags.has("restart"))
      throw new Refusal("--restart was removed for lane reviews: dori review <key> runs a fresh reviewer");
    const r = await reviewLane(d, laneKey, one(a, "model") ?? loadReviewSettings(d.store.root).model);
    console.log(`REVIEW ${laneKey} tip=${r.tip} ${r.verdict === "CLEAR" ? "self-check passed" : "self-check blocked"}`);
    return r.verdict === "CLEAR" ? 0 : 1;
  }
  if (x === undefined) throw new Refusal("missing PR or lane key");
  const r = await review(d, x, one(a, "model") ?? loadReviewSettings(d.store.root).model);
  // A self-check, not a review: the receipt keeps CLEAR for the merge gate, but the printed word is never CLEAR.
  console.log(`REVIEW ${x} head=${r.sha} ${r.verdict === "CLEAR" ? "self-check passed" : "self-check blocked"}`);
  return r.verdict === "CLEAR" ? 0 : 1;
}
