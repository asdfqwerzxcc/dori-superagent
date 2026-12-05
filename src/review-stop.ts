// The cleanup a dead review worker leaves: close its tab, kill its verified detached reviewer, and settle the row.

import type { Deps } from "./harness.ts";
import { HOSTNAME, pidAlive, processStartTime } from "./process-identity.ts";
import { announceRun, readSessionRef } from "./review-meta.ts";
import { killReviewTree } from "./review-kill.ts";
import { firstLine, readRunJob, REVIEW_CLOSE_ATTEMPTS, runPath, writeRunJob, type ReviewRunJob } from "./review-run.ts";
import { parseRef } from "./runtime/types.ts";

/** The terminal events a dead worker's cleanup can report. */
export type StopEvent = {
  readonly pr?: string;
  readonly action: "review-done" | "review-failed";
  readonly detail?: string;
};

/** Closes the review's tab once the job is terminal, retrying a bounded number of times before giving up. */
export async function closeJobSession(d: Deps, job: ReviewRunJob): Promise<void> {
  if (job.sessionClosedAt !== undefined) return;
  if (job.host !== undefined && job.host !== HOSTNAME) return;
  const session = job.session ?? readSessionRef(d.store.root, job.job);
  if (session === undefined) return;
  const ref = parseRef(session);
  if (ref === undefined) return;
  const latest = readRunJob(runPath(d.store.root, job.job)) ?? job;
  if (latest.sessionClosedAt !== undefined) return;
  const attempts = (latest.sessionCloseAttempts ?? 0) + 1;
  try {
    await d.runtimes.for(ref).close(ref);
    writeRunJob(d.store.root, { ...latest, sessionClosedAt: d.now(), sessionCloseAttempts: attempts });
  } catch (e) {
    const failed = { ...latest, sessionCloseAttempts: attempts, sessionCloseError: firstLine(e) };
    // A bounded retry: a dead runtime must not retry forever, and a transient one gets another pass.
    writeRunJob(d.store.root, attempts >= REVIEW_CLOSE_ATTEMPTS ? { ...failed, sessionClosedAt: d.now() } : failed);
  }
}

export type StopDeadOutcome = { readonly gone: boolean; readonly why?: string };

/** A dead worker's reviewer is detached: kill its verified tree so a stalled model call cannot outlive the job. */
export function stopDeadReviewer(job: ReviewRunJob): StopDeadOutcome {
  if (job.reviewerPid === undefined) return { gone: true };
  if (job.host !== undefined && job.host !== HOSTNAME) return { gone: true };
  if (job.reviewerStartTime === undefined || job.reviewerStartTime === null) {
    // The worker died between recording the pid and its start time; the pid was just recorded, so kill it if alive.
    if (!pidAlive(job.reviewerPid)) return { gone: true };
    const outcome = killReviewTree(job.reviewerPid);
    if (outcome.ok) return { gone: true };
    process.stderr.write(`dori: could not stop the dead review's reviewer (pid ${job.reviewerPid}): ${outcome.why}\n`);
    return { gone: false, why: outcome.why };
  }
  if (processStartTime(job.reviewerPid) !== job.reviewerStartTime) return { gone: true };
  const outcome = killReviewTree(job.reviewerPid);
  if (outcome.ok) return { gone: true };
  process.stderr.write(`dori: could not stop the dead review's reviewer (pid ${job.reviewerPid}): ${outcome.why}\n`);
  return { gone: false, why: outcome.why };
}

/** Completes a dead worker's job from the receipt it left, or fails it once its reviewer is gone. */
export async function settleDeadWorker(
  d: Deps,
  latest: ReviewRunJob,
  report: (event: StopEvent) => void,
): Promise<void> {
  const receipt = latest.sha === undefined ? undefined : d.store.receipt(latest.pr, latest.sha);
  if (receipt !== undefined) {
    const done: ReviewRunJob = {
      ...latest,
      state: "done",
      verdict: receipt.verdict,
      sha: receipt.sha,
      finishedAt: d.now(),
    };
    writeRunJob(d.store.root, done);
    if (await announceRun(d, done))
      report({
        pr: done.pr,
        action: "review-done",
        detail: `${receipt.verdict} receipt at ${receipt.sha.slice(0, 12)}`,
      });
    await closeJobSession(d, done);
    return;
  }
  const failed: ReviewRunJob = {
    ...latest,
    state: "failed",
    ...(latest.reviewerPid === undefined ? {} : { stopReason: "killed" as const }),
    error: latest.error ?? `the review worker (pid ${latest.workerPid}) exited without writing a receipt`,
    finishedAt: d.now(),
  };
  writeRunJob(d.store.root, failed);
  if (await announceRun(d, failed))
    report({ pr: failed.pr, action: "review-failed", detail: failed.error ?? "worker exited" });
  await closeJobSession(d, failed);
}
