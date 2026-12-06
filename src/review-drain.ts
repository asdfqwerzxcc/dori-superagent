// The duty half of background reviews: report the last progress row, notice a worker that died without a receipt,
// close a finished review's session, and tell the lead once when a review passes two hours. It never kills a live
// review; a dead worker's detached reviewer is the one process it stops.

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { HOSTNAME } from "./process-identity.ts";
import { announceRun, claimMarker, pruneRuns, releaseMarker } from "./review-meta.ts";
import { harvestSessionVerdict } from "./review-harvest.ts";
import { closeJobSession, settleDeadWorker, stopDeadReviewer } from "./review-stop.ts";
import {
  activeJobs,
  duration,
  progressOf,
  readRunJob,
  REVIEW_LAUNCH_MS,
  REVIEW_SLOW_MS,
  runFiles,
  runPath,
  runsDir,
  type ReviewRunJob,
  workerState,
  writeRunJob,
} from "./review-run.ts";

export type ReviewRunEvent = {
  readonly pr?: string;
  readonly action:
  | "review-starting"
  | "review-running"
  | "review-slow"
  | "review-done"
  | "review-failed"
  | "review-stopping"
  | "review-record-dropped";
  readonly detail?: string;
};

export type DrainRunsOptions = {
  readonly longMs?: number | undefined;
  readonly launchMs?: number | undefined;
  readonly readStartTime?: ((pid: number) => number | null) | undefined;
};

/** Drops records that cannot be read as jobs, so a corrupt row never wedges the review list. */
function dropInvalidRuns(root: string, events: ReviewRunEvent[]): void {
  let names: string[];
  try {
    names = readdirSync(runsDir(root)).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(runsDir(root), name);
    const job = readRunJob(path);
    if (job !== undefined && name === `${job.job}.json`) continue;
    rmSync(path, { force: true });
    events.push({ action: "review-record-dropped", detail: name });
  }
}

/**
 * Reports the last progress row, notices a worker that died without a receipt, closes a finished review's session,
 * and tells the lead once when a review has run past `longMs`. A live review is never killed or shortened; a launching
 * job that never writes its running row fails after the bounded `launchMs` window.
 */
export async function drainReviewRuns(d: Deps, opts: DrainRunsOptions = {}): Promise<ReviewRunEvent[]> {
  const events: ReviewRunEvent[] = [];
  dropInvalidRuns(d.store.root, events);
  const longMs = opts.longMs ?? REVIEW_SLOW_MS;
  const launchMs = opts.launchMs ?? REVIEW_LAUNCH_MS;
  for (const { job } of runFiles(d.store.root)) {
    if (job.state === "done" || job.state === "failed") {
      if (await announceRun(d, job))
        events.push({
          pr: job.pr,
          action: job.state === "done" ? "review-done" : "review-failed",
          detail:
            job.state === "done"
              ? `${job.verdict ?? "?"} receipt at ${job.sha?.slice(0, 12) ?? "?"}`
              : (job.error ?? "no reason given"),
        });
      await closeJobSession(d, job);
      continue;
    }
    if (job.state === "stopping") {
      if (job.host !== undefined && job.host !== HOSTNAME) continue;
      const latest = readRunJob(runPath(d.store.root, job.job)) ?? job;
      if (latest.state !== "stopping") continue;
      const outcome = stopDeadReviewer(latest);
      if (!outcome.gone) {
        events.push({
          pr: latest.pr,
          action: "review-stopping",
          detail: `reviewer ${latest.reviewerPid ?? "?"} still running${outcome.why === undefined ? "" : `: ${outcome.why}`}`,
        });
        continue;
      }
      await settleDeadWorker(d, latest, (event) => events.push(event));
      continue;
    }
    const elapsed = Math.max(0, d.now() - job.startedAt);
    const launching = job.workerPid === undefined && (job.state === "starting" || job.state === "running");
    if (launching && elapsed >= launchMs) {
      const latest = readRunJob(runPath(d.store.root, job.job)) ?? job;
      if (latest.workerPid === undefined && (latest.state === "starting" || latest.state === "running")) {
        const harvested = await harvestSessionVerdict(d, latest);
        if (harvested !== undefined && "verdict" in harvested) {
          const done: ReviewRunJob = {
            ...latest,
            state: "done",
            verdict: harvested.verdict,
            finishedAt: d.now(),
          };
          writeRunJob(d.store.root, done);
          const where = harvested.lane === undefined ? "PR receipt" : `lane receipt for ${harvested.lane}`;
          if (await announceRun(d, done))
            events.push({ pr: done.pr, action: "review-done", detail: `${done.verdict} ${where} harvested from the verdict file` });
          await closeJobSession(d, done);
          continue;
        }
        if (harvested !== undefined) {
          // A verdict exists but earned no receipt: say why, so a row beside a written verdict is traceable.
          events.push({ pr: latest.pr, action: "review-failed", detail: harvested.failure });
          continue;
        }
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
            events.push({
              pr: done.pr,
              action: "review-done",
              detail: `${receipt.verdict} receipt at ${receipt.sha.slice(0, 12)}`,
            });
          await closeJobSession(d, done);
          continue;
        }
        const failed: ReviewRunJob = {
          ...latest,
          state: "failed",
          error: `the review worker did not write its running row within ${Math.round(launchMs / 1000)}s`,
          finishedAt: d.now(),
        };
        writeRunJob(d.store.root, failed);
        if (await announceRun(d, failed))
          events.push({ pr: failed.pr, action: "review-failed", detail: failed.error ?? "launch failed" });
        await closeJobSession(d, failed);
        continue;
      }
    }
    const state = job.state === "running" ? workerState(job, opts.readStartTime) : "unknown";
    if (state === "dead") {
      const latest = readRunJob(runPath(d.store.root, job.job)) ?? job;
      if (latest.state !== "running") continue;
      const outcome = stopDeadReviewer(latest);
      if (!outcome.gone) {
        const stopping: ReviewRunJob = {
          ...latest,
          state: "stopping",
          error:
            `the review worker (pid ${latest.workerPid}) exited; its reviewer ` +
            `(pid ${latest.reviewerPid ?? "?"}) is still running${outcome.why === undefined ? "" : `: ${outcome.why}`}`,
        };
        writeRunJob(d.store.root, stopping);
        events.push({ pr: stopping.pr, action: "review-stopping", detail: stopping.error ?? "reviewer still running" });
        continue;
      }
      await settleDeadWorker(d, latest, (event) => events.push(event));
      continue;
    }
    events.push({
      pr: job.pr,
      action: launching ? "review-starting" : "review-running",
      detail: `${duration(elapsed)}; ${progressOf(job, d.now())}`,
    });
    if (!launching && elapsed >= longMs && job.slowNotifiedAt === undefined) {
      const latest = readRunJob(runPath(d.store.root, job.job)) ?? job;
      if (latest.slowNotifiedAt !== undefined || latest.state === "done" || latest.state === "failed") continue;
      if (!claimMarker(d.store.root, job.job, "slow")) continue;
      const text =
        `[REVIEW ${latest.pr}] still running after ${duration(elapsed)}; not interrupted (job ${latest.job}). ` +
        `${progressOf(latest, d.now())}; log ${latest.log}`;
      try {
        const sent = await tellLead(d, text, "review");
        if (sent === undefined) {
          releaseMarker(d.store.root, job.job, "slow");
          continue;
        }
        writeRunJob(d.store.root, { ...latest, slowNotifiedAt: d.now() });
        events.push({ pr: latest.pr, action: "review-slow", detail: "notified once; left running" });
      } catch {
        // Retry the one notice on the next pass; the review keeps running either way.
        releaseMarker(d.store.root, job.job, "slow");
      }
    }
  }
  pruneRuns(d.store.root, d.now());
  return events;
}

/** One line per active review for `dori status`, or every recent row for `dori review --list`. */
export function reviewRunLines(d: Deps, all = false): string[] {
  const jobs = all ? runFiles(d.store.root).map(({ job }) => job) : activeJobs(d.store.root);
  return jobs.map((job) => {
    const elapsed = duration(Math.max(0, d.now() - job.startedAt));
    const deadline =
      job.deadlineMs === undefined
        ? "deadline=?"
        : `deadline=${duration(job.deadlineMs)}` +
        (job.deadlineAt === undefined ? "" : ` remaining=${duration(job.deadlineAt - d.now())}`);
    const output =
      `bytes=${job.bytes ?? 0}` +
      (job.lastOutputAt === undefined
        ? " lastOutput=never"
        : ` lastOutput=${duration(d.now() - job.lastOutputAt)} ago`);
    const stop = job.stopReason === undefined ? "" : ` stop=${job.stopReason}`;
    return (
      `REVIEW ${job.pr} ${job.state} ${elapsed} last=${JSON.stringify(job.lastLine ?? "no output yet")} ` +
      `${deadline} ${output}${stop} job=${job.job}`
    );
  });
}
