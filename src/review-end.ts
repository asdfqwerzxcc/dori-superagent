// What a supervised review writes when it ends: the receipt a verdict earns, the failure record a stall or a death
// leaves, and the one retry a failure opens. Nothing here reads a pane.

import type { Deps } from "./harness.ts";
import { attestLane, recordFailedReview } from "./lane-receipt.ts";
import type { ReviewRunEvent } from "./review-events.ts";
import { announceRun } from "./review-meta.ts";
import { firstLine, writeRunJob, type ReviewRunJob } from "./review-run.ts";
import { startLaneReview, startPrReview } from "./review-session.ts";
import { closeReviewSession } from "./review-stop.ts";

export type DrainOptions = {
  readonly longMs?: number;
  readonly launchMs?: number;
  readonly stallMs?: number;
  readonly noRetry?: boolean;
};

/** Which duty field names this review: `lane` for a lane review, `pr` for a PR review. */
export const jobTarget = (job: ReviewRunJob): { readonly lane?: string; readonly pr?: string } =>
  job.lane === undefined ? { pr: job.pr ?? job.job } : { lane: job.lane };

const receiptPathOf = (d: Deps, job: ReviewRunJob): string | undefined =>
  job.lane === undefined
    ? d.store.receipts.receiptPath(job.pr ?? "", job.sha)
    : d.store.receipts.laneReceiptPath(job.lane, job.sha);

/**
 * Records the verdict a reviewer wrote. A lane verdict goes through the attest binding, so a lane that moved after its
 * review is refused; a PR verdict writes the receipt at the reviewed head. A refusal is a failed review, never a pass.
 */
export async function recordVerdict(d: Deps, job: ReviewRunJob, verdict: "CLEAR" | "BLOCK"): Promise<ReviewRunJob> {
  const reviewer = job.model === undefined ? "review-session" : `review-session ${job.model}`;
  const evidence = [job.prompt, ...(job.diffPath === undefined ? [] : [job.diffPath])];
  if (job.lane !== undefined) {
    // attestLane records this lane's dori.review_completed event; recording it here too would count one verdict twice.
    await attestLane(d, job.lane, { verdict, reviewer, evidence });
  } else {
    d.store.saveReceipt({
      pr: job.pr ?? "",
      sha: job.sha,
      verdict,
      model: reviewer,
      at: d.now(),
      summary: [`review session ${job.job}`, ...evidence].join("\n"),
    });
    d.usage.record({ name: "dori.review_completed", verdict });
  }
  const receipt = receiptPathOf(d, job);
  return { ...job, state: "done", verdict, finishedAt: d.now(), ...(receipt === undefined ? {} : { receipt }) };
}

export async function fail(
  d: Deps,
  job: ReviewRunJob,
  stop: "reviewer_timeout" | "reviewer_dead",
  error: string,
): Promise<ReviewRunJob> {
  const line = job.lastLine === undefined ? "" : `; last line ${JSON.stringify(job.lastLine)}`;
  const detail = `${error}${line}`;
  if (job.lane !== undefined) {
    // A CLEAR that landed while this attempt ran (an attest, a stale writer) is cleared again before the failure lands.
    d.store.clearLaneClears(job.lane, job.sha);
    try {
      const evidence = [job.prompt, ...(job.diffPath === undefined ? [] : [job.diffPath])];
      await recordFailedReview(d, job.lane, { verdict: stop, detail, evidence });
    } catch (e) {
      process.stderr.write(`dori: could not record the failed review of lane ${job.lane} (${firstLine(e)})\n`);
    }
  } else if (job.pr !== undefined) {
    // A PR failure has no failure verdict to write: re-clear the head so nothing an earlier attempt wrote can be trusted.
    d.store.clearReceipt(job.pr, job.sha);
  }
  return { ...job, state: "failed", stop, error: detail, finishedAt: d.now() };
}

export async function openRetry(d: Deps, job: ReviewRunJob, events: ReviewRunEvent[]): Promise<void> {
  if (job.retries !== undefined || job.retryJob !== undefined) return;
  try {
    const opts = job.model === undefined ? {} : { model: job.model };
    const started =
      job.lane !== undefined ? await startLaneReview(d, job.lane, opts) : await startPrReview(d, job.pr ?? "", opts);
    writeRunJob(d.store.root, { ...started.job, retries: 1, fromJob: job.job });
    writeRunJob(d.store.root, { ...job, retryJob: started.job.job });
    events.push({
      ...jobTarget(job),
      action: "review-retried",
      detail: `${job.stop ?? "failed"} -> new job ${started.job.job}`,
    });
  } catch (e) {
    events.push({ ...jobTarget(job), action: "review-retried", detail: `no retry opened: ${firstLine(e)}` });
  }
}

export async function settle(d: Deps, job: ReviewRunJob, events: ReviewRunEvent[], opts: DrainOptions): Promise<void> {
  // A superseded job is terminal by replacement, not by failure: its successor is already running, so it is neither
  // announced to the lead as a failure nor retried into a duplicate reviewer.
  if (job.superseded === true) {
    await closeReviewSession(d, job);
    return;
  }
  if (await announceRun(d, job))
    events.push({
      ...jobTarget(job),
      action: job.state === "done" ? "review-done" : "review-failed",
      detail:
        job.state === "done"
          ? `${job.verdict ?? "?"} receipt ${job.receipt ?? ""}`.trim()
          : `${job.stop ?? "failed"}: ${job.error ?? "no reason given"}`,
    });
  await closeReviewSession(d, job);
  if (job.state === "failed" && opts.noRetry !== true) await openRetry(d, job, events);
}
