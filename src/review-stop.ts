// Closing a finished review's pane, and the one forced close when its lane is dropped: the only cleanup a review
// session needs. A close is retried a bounded number of times so a runtime that is briefly down cannot keep a row open.

import type { Deps } from "./harness.ts";
import {
  activeJobs,
  firstLine,
  readRunJob,
  REVIEW_CLOSE_ATTEMPTS,
  runPath,
  writeRunJob,
  type ReviewRunJob,
} from "./review-run.ts";
import { parseRef } from "./runtime/types.ts";

/** Closes the review's pane once the job is terminal. A failed close is retried next pass, up to REVIEW_CLOSE_ATTEMPTS. */
export async function closeReviewSession(d: Deps, job: ReviewRunJob): Promise<void> {
  if (job.closedAt !== undefined || job.session === undefined) return;
  if (job.state !== "done" && job.state !== "failed") return;
  const ref = parseRef(job.session);
  if (ref === undefined) return;
  const latest = readRunJob(runPath(d.store.root, job.job)) ?? job;
  if (latest.closedAt !== undefined) return;
  const attempts = (latest.closeAttempts ?? 0) + 1;
  try {
    await d.runtimes.for(ref).close(ref);
    writeRunJob(d.store.root, { ...latest, closedAt: d.now(), closeAttempts: attempts });
  } catch (e) {
    const attempted = { ...latest, closeAttempts: attempts, closeError: firstLine(e) };
    writeRunJob(d.store.root, attempts >= REVIEW_CLOSE_ATTEMPTS ? { ...attempted, closedAt: d.now() } : attempted);
  }
}

/** Closes every live review of `lane`, so a dropped lane leaves no reviewer reading a worktree that is about to go. */
export async function cancelLaneReview(d: Deps, lane: string): Promise<string[]> {
  const failures: string[] = [];
  for (const job of activeJobs(d.store.root).filter((open) => open.lane === lane)) {
    const ref = job.session === undefined ? undefined : parseRef(job.session);
    if (ref !== undefined) {
      try {
        await d.runtimes.for(ref).close(ref);
      } catch (e) {
        failures.push(`${job.job}: ${firstLine(e)}`);
        continue;
      }
    }
    writeRunJob(d.store.root, {
      ...job,
      state: "failed",
      stop: "reviewer_dead",
      error: `the lane was dropped while this review was running`,
      closedAt: d.now(),
      finishedAt: d.now(),
    });
  }
  return failures;
}
