// The record a stopped review leaves: its error, and the BLOCK receipt that names the guard and lists the diff as
// Unverified.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { duration } from "./review-run.ts";
import { capReviewText, reviewTextPath } from "./review-text.ts";
import type { ReviewTimeout } from "./review-timeout.ts";

export class ReviewTimeoutError extends Error {
  constructor(
    message: string,
    readonly diagnostic: string | undefined,
    readonly outcome: ReviewTimeout,
  ) {
    super(message);
  }
}

/** A reviewer that finished a turn without a usable verdict: one of the two failures a restart may cure. */
export class ReviewNoVerdictError extends Error {}

/** A reviewer process that ended with a non-zero code: an abnormal exit, never a verdict and never a restart. */
export class ReviewExitError extends Error {}

export function stopSummary(name: string, out: ReviewTimeout, diagnostic: string | undefined): string {
  return [
    `stopped before a verdict: ${out.stopReason} after ${duration(out.elapsedMs)}` +
      (out.stopReason === "stalled" ? ` with no new output for ${duration(out.lastOutputAgeMs)}` : "") +
      ` (${name})`,
    "Unverified: the review did not finish, so the diff is unreviewed",
    out.stdout === "" ? "no output at all (0 B) — treat as unverified" : "",
    diagnostic === undefined ? "" : `partial output ${diagnostic}`,
  ]
    .filter(Boolean)
    .join("; ");
}

export function recordStoppedReview(
  d: Deps,
  pr: string,
  sha: string,
  model: string,
  name: string,
  out: ReviewTimeout,
  diagnostic: string | undefined,
): void {
  if (!out.spawned) return;
  const reviewPath = reviewTextPath(d.store.root, pr, sha);
  try {
    mkdirSync(join(d.store.root, "receipts"), { recursive: true });
    writeFileSync(reviewPath, out.stdout.trim() === "" ? "" : capReviewText(out.stdout), { mode: 0o600 });
    d.store.saveReceipt({
      pr,
      sha,
      verdict: "BLOCK",
      model,
      at: d.now(),
      summary: stopSummary(name, out, diagnostic),
    });
    d.usage.record({ name: "dori.review_completed", verdict: "BLOCK" });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    process.stderr.write(`dori: could not record the stopped review as BLOCK (${why})\n`);
  }
}
