// The worker half of a background review: the command a review session runs. It writes the same receipt the
// foreground `dori review <PR>` writes, keeps a progress row while the reviewer runs, and records a bounded timeout
// as a failed job instead of waiting forever.

import { appendFileSync, chmodSync } from "node:fs";
import type { Deps } from "./harness.ts";
import { loadReviewSettings } from "./hooks.ts";
import { HOSTNAME, processStartTime } from "./process-identity.ts";
import { Refusal } from "./refusal.ts";
import { reviewIdleFromEnv, reviewTimeoutFromEnv } from "./review-exec.ts";
import { review, ReviewTimeoutError, type ReviewOutput } from "./review-pr.ts";
import { ReviewNoVerdictError } from "./review-stopped.ts";
import { VERDICT_TAIL_LINES } from "./verdict.ts";
import type { ReviewSandboxCleanup } from "./review-sandbox.ts";
import { announceRun, readSessionRef } from "./review-meta.ts";
import {
  firstLine,
  JOB_RE,
  lastNonEmptyLine,
  progressOf,
  readRunJob,
  REVIEW_PROGRESS_MS,
  reviewLogPath,
  runPath,
  runsDir,
  type ReviewRunJob,
  writeRunJob,
} from "./review-run.ts";

/** At most one progress write per second of a reviewer that streams output, plus the periodic heartbeat. */
const PROGRESS_WRITE_MS = 1000;

export type RunReviewOptions = {
  readonly progressMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly idleMs?: number | undefined;
  readonly cleanupSandbox?: (root: string, dir: string, job: string) => ReviewSandboxCleanup;
};

/**
 * Reviews the PR, writes the receipt through the same `review()` the foreground command uses, keeps a progress row
 * while it runs, and records the verdict or a bounded failure. The reviewer process is killed at the deadline, so a
 * stalled model call ends as `failed` with its reason instead of a job that never finishes.
 */
export async function runReviewJob(d: Deps, id: string, opts: RunReviewOptions = {}): Promise<ReviewRunJob> {
  if (!JOB_RE.test(id)) throw new Refusal(`invalid review job id ${id}`);
  const path = runPath(d.store.root, id);
  const initial = readRunJob(path);
  if (initial === undefined) throw new Refusal(`no review job ${id} under ${runsDir(d.store.root)}`);
  if (initial.state === "done" || initial.state === "failed" || initial.state === "stopping") return initial;

  const session = readSessionRef(d.store.root, id);
  let current: ReviewRunJob = {
    ...initial,
    state: "running",
    workerPid: process.pid,
    host: HOSTNAME,
    startTime: processStartTime(process.pid),
    heartbeatAt: d.now(),
    ...(session === undefined ? {} : { session }),
  };
  writeRunJob(d.store.root, current);
  const logPath = reviewLogPath(d.store.root, id);
  try {
    appendFileSync(logPath, "", { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(logPath, 0o600);
  } catch {
    // A log that cannot be created must not stop the receipt; the progress row still carries the last line.
  }
  let bytes = initial.bytes ?? 0;
  let stdoutBytes = initial.stdoutBytes ?? 0;
  let lastLine = initial.lastLine;
  let lastOutputAt = initial.lastOutputAt;
  let lastWriteAt = 0;
  const progressFields = (): Partial<Pick<ReviewRunJob, "bytes" | "stdoutBytes" | "lastLine" | "lastOutputAt">> => ({
    bytes,
    stdoutBytes,
    ...(lastLine === undefined ? {} : { lastLine }),
    ...(lastOutputAt === undefined ? {} : { lastOutputAt }),
  });
  const persist = (patch: Partial<ReviewRunJob>): void => {
    // Duty may have written `slowNotifiedAt` or `announcedAt` while this worker runs; merge, never overwrite.
    // A row that cannot be written must not stop the reviewer or cancel its deadline; the log keeps the progress.
    try {
      const latest = readRunJob(path) ?? current;
      current = { ...latest, ...patch };
      writeRunJob(d.store.root, current);
    } catch {
      // The log and the receipt still carry what happened.
    }
  };
  const onOutput = (out: ReviewOutput): void => {
    const size = Buffer.byteLength(out.chunk, "utf8");
    bytes += size;
    if (out.stream === "stdout") stdoutBytes += size;
    lastOutputAt = d.now();
    const line = lastNonEmptyLine(out.chunk);
    if (line !== undefined) lastLine = line;
    try {
      appendFileSync(logPath, out.chunk);
    } catch {
      // The progress row still carries the byte count and the last line when the log is unwritable.
    }
    // Streaming output is throttled; the heartbeat below is the periodic record even when the reviewer is silent.
    if (d.now() - lastWriteAt >= PROGRESS_WRITE_MS) {
      lastWriteAt = d.now();
      persist(progressFields());
    }
  };
  const timer = setInterval(
    () => persist({ ...progressFields(), heartbeatAt: d.now() }),
    opts.progressMs ?? REVIEW_PROGRESS_MS,
  );
  timer.unref?.();
  const onProgress = (line: string): void => {
    lastLine = line;
    try {
      appendFileSync(logPath, `${line}\n`);
    } catch {
      // The progress row still carries the line when the log is unwritable.
    }
    persist({ lastLine: line, heartbeatAt: d.now() });
  };
  try {
    const limitMs = opts.timeoutMs ?? reviewTimeoutFromEnv();
    const idleMs = opts.idleMs ?? reviewIdleFromEnv();
    persist({ deadlineMs: limitMs, deadlineAt: d.now() + limitMs, idleMs });
    const run = () =>
      review(d, initial.pr, initial.model ?? loadReviewSettings(d.store.root).model, {
        onOutput,
        onHead: (sha) => persist({ sha }),
        onSpawn: (pid) => {
          if (pid === undefined) return;
          persist({ reviewerPid: pid });
          persist({ reviewerStartTime: processStartTime(pid) });
        },
        onProgress,
        timeoutMs: limitMs,
        idleMs,
        ...(opts.progressMs === undefined ? {} : { progressMs: opts.progressMs }),
        ...(opts.cleanupSandbox === undefined ? {} : { cleanupSandbox: opts.cleanupSandbox }),
      });
    const result = await run().catch(async (e: unknown) => {
      if (!(e instanceof ReviewNoVerdictError)) throw e;
      // A reviewer that ends its turn without a verdict is restarted once, in a fresh process: a silence the first
      // pane never answered may be the pane, not the diff. A second silence is a failed review, never a pass.
      onProgress(`dori: no verdict in the reviewer's last ${VERDICT_TAIL_LINES} lines; restarting the reviewer once`);
      persist({ attempts: 2 });
      return run().catch((again: unknown) => {
        if (!(again instanceof ReviewNoVerdictError)) throw again;
        throw new ReviewNoVerdictError(`no verdict after 2 attempts: ${firstLine(again)}`);
      });
    });
    persist({
      state: "done",
      verdict: result.verdict,
      sha: result.sha,
      stopReason: "verdict",
      ...progressFields(),
      heartbeatAt: d.now(),
      finishedAt: d.now(),
    });
    await announceRun(d, current);
    return current;
  } catch (e) {
    const timeout = e instanceof ReviewTimeoutError ? e : undefined;
    const diagnostic = timeout?.diagnostic;
    const stopping = timeout?.outcome.reported === true && !timeout.outcome.killed && !timeout.outcome.exited;
    persist({
      state: stopping ? "stopping" : "failed",
      error: firstLine(e),
      ...(timeout === undefined ? {} : { stopReason: timeout.outcome.stopReason }),
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...progressFields(),
      heartbeatAt: d.now(),
      ...(stopping ? {} : { finishedAt: d.now() }),
    });
    if (!stopping) {
      try {
        appendFileSync(
          logPath,
          `dori: review stopped: ${current.stopReason ?? "failed"}; ${progressOf(current, d.now())}\n`,
        );
      } catch {
        // The progress row still carries the stop when the log is unwritable.
      }
    }
    if (!stopping) await announceRun(d, current);
    return current;
  } finally {
    clearInterval(timer);
  }
}
