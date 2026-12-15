// One reviewer process under a deadline and an idle guard: progress lines while it runs, a tree kill when it stops
// earning its time, and a stop result instead of a promise that may never settle. A stop is not a verdict; the caller
// records it.

import { killReviewTree, stopReviewer, type KillTree } from "./review-kill.ts";
import { stopOnSignals } from "./review-signals.ts";
import { duration, REVIEW_PROGRESS_MS } from "./review-run.ts";
import type { ReviewTimeout } from "./review-timeout.ts";
import type { Exec, ExecOptions, ExecResult, SpawnedProcess } from "./runtime/exec.ts";
import { REVIEW_CEILING } from "./worker-limits.ts";

export type { KillTree, ReviewTimeout };
export { timeoutReason } from "./review-timeout.ts";

/** How long a killed reviewer gets to report its exit; the stop stands whether or not it does. */
const KILL_GRACE_MS = 250;
/** The deadline is the review ceiling's own wall clock, so the prompt and the kill cannot drift apart. */
export const REVIEW_CEILING_MS = REVIEW_CEILING.wallMinutes * 60_000;
/** A reviewer that emits nothing for this long is stalled, not merely slow. */
export const REVIEW_IDLE_MS = 30 * 60_000;
/** A background reviewer's idle guard is capped here: its worker restarts one silent process instead of waiting. */
export const REVIEW_SILENCE_MS = 5 * 60_000;
/** setTimeout's ceiling: a larger delay is clamped to about 1 ms by the platform. */
export const MAX_REVIEW_TIMEOUT_MS = 2_147_483_647;

const positiveOr = (raw: string | undefined, fallback: number): number => {
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 1 ? Math.min(ms, MAX_REVIEW_TIMEOUT_MS) : fallback;
};

/** `DORI_REVIEW_TIMEOUT_MS` when positive, else the review ceiling's wall clock; clamped to the timer ceiling. */
export function reviewTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return positiveOr(env["DORI_REVIEW_TIMEOUT_MS"], REVIEW_CEILING_MS);
}

/** `DORI_REVIEW_IDLE_MS` when positive, else 30 minutes; clamped to the timer ceiling. */
export function reviewIdleFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return positiveOr(env["DORI_REVIEW_IDLE_MS"], REVIEW_IDLE_MS);
}

export type ReviewExecOutcome = { readonly kind: "exit"; readonly result: ExecResult } | ReviewTimeout;

export type ReviewExecOptions = {
  /** Milliseconds until the kill; zero or less reports a timeout without spawning. */
  readonly timeoutMs: number;
  /** Milliseconds of silence until the kill; defaults to DORI_REVIEW_IDLE_MS, never past the total deadline. */
  readonly idleMs?: number;
  /** Named in every progress line, e.g. `review o/r#17 at bed03f5f`. */
  readonly label: string;
  readonly progressMs?: number;
  /** Progress sink; defaults to one stderr line per tick. Tests collect these instead of capturing stderr. */
  readonly onProgress?: (line: string) => void;
  /** Defaults to killReviewTree. A kill that throws or fails falls back to the direct process kill. */
  readonly killTree?: KillTree;
};

/** A caller's sink must not break the run: the capture still holds the output, and a throw would cancel the deadline. */
const emit = (sink: ((chunk: string) => void) | undefined, chunk: string): void => {
  try {
    sink?.(chunk);
  } catch {
    // The run continues; the captured output is the record.
  }
};

type StopOutcome = { readonly ok: boolean; readonly why?: string };

/**
 * Runs `exec` with a total deadline and an idle guard. Output still reaches the caller's sinks as it arrives, a
 * still-running process writes a progress line every `progressMs`, and a run that goes silent or outlives the deadline
 * is killed and returned as a stop with its partial output, so the caller can fail loudly without ever mistaking
 * silence for an answer.
 */
export async function execReview(
  exec: Exec,
  cmd: string,
  argv: readonly string[],
  options: ExecOptions | undefined,
  opts: ReviewExecOptions,
): Promise<ReviewExecOutcome> {
  if (opts.timeoutMs <= 0)
    return {
      kind: "timeout",
      stopReason: "timeout",
      lastOutputAgeMs: 0,
      spawned: false,
      reported: false,
      killed: false,
      exited: false,
      elapsedMs: 0,
      bytes: 0,
      stdout: "",
      stderr: "",
    };
  const started = Date.now();
  const killTree = opts.killTree ?? killReviewTree;
  const progress = opts.onProgress ?? ((line: string) => process.stderr.write(`${line}\n`));
  const idleMs = Math.min(
    opts.idleMs !== undefined && opts.idleMs > 0 ? opts.idleMs : reviewIdleFromEnv(),
    opts.timeoutMs,
  );
  // The total deadline always wins a tie: a shorter budget is not an idle guard.
  const idleArmed = idleMs < opts.timeoutMs;
  let bytes = 0;
  let stdout = "";
  let stderr = "";
  let lastOutputAt = started;
  let proc: SpawnedProcess | undefined;
  let stopped = false;
  let stopReason: "timeout" | "stalled" = "timeout";
  let reported = false;
  let killed = false;
  let killError: string | undefined;
  let fire: () => void = () => {};
  let fireIdle: () => void = () => {};
  const recordStop = (outcome: StopOutcome): void => {
    killed = outcome.ok || killed;
    if (!outcome.ok && outcome.why !== undefined) killError = outcome.why;
  };
  let interrupted = false;
  const cleanupSignals = stopOnSignals(() => {
    interrupted = true;
    if (reported) recordStop(stopReviewer(proc, killTree));
  });
  const deadlineHit = new Promise<"timeout">((resolve) => {
    fire = () => resolve("timeout");
  });
  const idleHit = new Promise<"stalled">((resolve) => {
    fireIdle = () => resolve("stalled");
  });
  const deadline = setTimeout(() => {
    stopped = true;
    try {
      recordStop(stopReviewer(proc, killTree));
    } finally {
      fire();
    }
  }, opts.timeoutMs);
  const idleBeat = idleArmed
    ? setInterval(
        () => {
          if (stopped || Date.now() - lastOutputAt < idleMs) return;
          stopped = true;
          stopReason = "stalled";
          try {
            recordStop(stopReviewer(proc, killTree));
          } finally {
            fireIdle();
          }
        },
        Math.max(10, Math.min(1_000, Math.floor(idleMs / 4))),
      )
    : undefined;
  idleBeat?.unref?.();
  const beat = setInterval(
    () => {
      const elapsed = Date.now() - started;
      const idleFor = Date.now() - lastOutputAt;
      try {
        progress(
          `dori: ${opts.label} still running after ${duration(elapsed)}; deadline ${duration(opts.timeoutMs)} ` +
            `(${duration(opts.timeoutMs - elapsed)} left); ${bytes} B captured; ` +
            `${bytes === 0 ? "no output at all yet" : `last output ${duration(idleFor)} ago`}; ` +
            `stall in ${duration(Math.max(0, idleMs - idleFor))}`,
        );
      } catch {
        // A broken progress sink must not stop the deadline.
      }
    },
    Math.max(1, opts.progressMs ?? REVIEW_PROGRESS_MS),
  );
  beat.unref?.();
  const pending = Promise.resolve().then(() =>
    exec(cmd, argv, {
      ...options,
      onSpawn: (p) => {
        proc = p;
        reported = true;
        if (stopped || interrupted) recordStop(stopReviewer(p, killTree));
        options?.onSpawn?.(p);
      },
      onStdout: (chunk) => {
        bytes += Buffer.byteLength(chunk, "utf8");
        stdout += chunk;
        lastOutputAt = Date.now();
        emit(options?.onStdout, chunk);
      },
      onStderr: (chunk) => {
        bytes += Buffer.byteLength(chunk, "utf8");
        stderr += chunk;
        lastOutputAt = Date.now();
        emit(options?.onStderr, chunk);
      },
    }),
  );
  pending.catch(() => {});
  try {
    const first = await Promise.race([
      pending.then((result) => ({ kind: "exit" as const, result })),
      deadlineHit.then(() => ({ kind: "stop" as const })),
      idleHit.then(() => ({ kind: "stop" as const })),
    ]);
    if (first.kind === "exit" && !stopped) return { kind: "exit", result: first.result };
    let exited = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<undefined>((resolve) => {
      graceTimer = setTimeout(() => resolve(undefined), KILL_GRACE_MS);
    });
    await Promise.race([
      pending.then(
        () => {
          exited = true;
        },
        () => {
          // A rejection while the process may still be alive is not an exit: try the kill again.
          recordStop(stopReviewer(proc, killTree));
        },
      ),
      grace,
    ]);
    clearTimeout(graceTimer);
    if (!killed && !exited && reported) recordStop(stopReviewer(proc, killTree));
    return {
      kind: "timeout",
      stopReason,
      lastOutputAgeMs: Date.now() - lastOutputAt,
      spawned: true,
      reported,
      exited,
      killed,
      ...(proc?.pid === undefined ? {} : { pid: proc.pid }),
      ...(killError === undefined ? {} : { killError }),
      elapsedMs: Date.now() - started,
      bytes,
      stdout,
      stderr,
    };
  } catch (e) {
    // An exec that fails after spawning must not leave the reviewer behind: stop its tree, then report.
    if (reported) recordStop(stopReviewer(proc, killTree));
    throw e;
  } finally {
    cleanupSignals();
    clearTimeout(deadline);
    clearInterval(beat);
    if (idleBeat !== undefined) clearInterval(idleBeat);
  }
}
