// One reviewer process under a deadline: progress lines while it runs, a tree kill at the deadline, and a timeout
// result instead of a promise that may never settle. A timeout is not a verdict, so the caller writes no receipt.

import { killReviewTree } from "./review-kill.ts";
import { stopOnSignals } from "./review-signals.ts";
import { duration, REVIEW_PROGRESS_MS } from "./review-run.ts";
import type { Exec, ExecOptions, ExecResult, SpawnedProcess } from "./runtime/exec.ts";

/** How long a killed reviewer gets to report its exit; the timeout stands whether or not it does. */
const KILL_GRACE_MS = 250;
/** The default deadline for the built-in reviewer: long enough for one large diff, short enough to fail a stalled call. */
export const REVIEW_DEADLINE_MS = 600_000;

/** setTimeout's ceiling: a larger delay is clamped to about 1 ms by the platform. */
export const MAX_REVIEW_TIMEOUT_MS = 2_147_483_647;

/** `DORI_REVIEW_TIMEOUT_MS` when positive, else the 10-minute default; clamped to the timer ceiling. */
export function reviewTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const ms = Number(env["DORI_REVIEW_TIMEOUT_MS"]);
  if (!Number.isFinite(ms) || ms < 1) return REVIEW_DEADLINE_MS;
  return Math.min(ms, MAX_REVIEW_TIMEOUT_MS);
}

/** A timeout names what was stopped: `spawned` separates an exhausted deadline from a killed run. */
export type ReviewTimeout = {
  readonly kind: "timeout";
  /** False when no process was started at all: the deadline was already exhausted. */
  readonly spawned: boolean;
  /** True once the exec reported its process handle through onSpawn. */
  readonly reported: boolean;
  /** True only when a stop reported success: the tree kill, or the direct kill fallback. */
  readonly killed: boolean;
  /** True when the exec settled during the kill grace: the process is gone, but it was not killed. */
  readonly exited: boolean;
  /** The reported pid, so a failed kill can still be named and retried. */
  readonly pid?: number;
  /** The last stop failure reason, when the kill did not succeed. */
  readonly killError?: string;
  readonly elapsedMs: number;
  readonly bytes: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type ReviewExecOutcome = { readonly kind: "exit"; readonly result: ExecResult } | ReviewTimeout;

/** Stops one reviewer tree; injectable so a test can make the kill itself fail. */
export type KillTree = (pid: number) => { readonly ok: boolean; readonly why?: string };

export type ReviewExecOptions = {
  /** Milliseconds until the kill; zero or less reports a timeout without spawning. */
  readonly timeoutMs: number;
  /** Named in every progress line, e.g. `review o/r#17 at bed03f5f`. */
  readonly label: string;
  readonly progressMs?: number;
  /** Progress sink; defaults to one stderr line per tick. Tests collect these instead of capturing stderr. */
  readonly onProgress?: (line: string) => void;
  /** Defaults to killReviewTree. A kill that throws or fails falls back to the direct process kill. */
  readonly killTree?: KillTree;
};

/** One sentence for the caller's error: what timed out, with how much budget, and whether anything was stopped. */
export function timeoutReason(name: string, out: ReviewTimeout, deadlineMs: number, remainingMs: number): string {
  const budget = `deadline ${duration(deadlineMs)}, ${duration(Math.max(0, remainingMs))} left`;
  if (!out.spawned)
    return `the review deadline was already exhausted before the ${name} started (${budget}); nothing was spawned and no receipt was written`;
  if (!out.reported)
    return `the ${name} hit the deadline before reporting a process (${budget}); no receipt was written`;
  const stop = out.killed
    ? "killed it"
    : out.exited
      ? "it exited during the kill grace"
      : `the kill failed, so it may still be running${out.killError === undefined ? "" : ` (${out.killError})`}`;
  return `the ${name} timed out after ${duration(out.elapsedMs)} with ${out.bytes} B captured (${budget}); ${stop} and no receipt was written`;
}

/** A caller's sink must not break the run: the capture still holds the output, and a throw would cancel the deadline. */
const emit = (sink: ((chunk: string) => void) | undefined, chunk: string): void => {
  try {
    sink?.(chunk);
  } catch {
    // The run continues; the captured output is the record.
  }
};

type StopOutcome = { readonly ok: boolean; readonly why?: string };

/** Ends the reviewer and the tree it started; never throws, so a failing kill cannot stop the timeout. */
function stop(proc: SpawnedProcess | undefined, killTree: KillTree): StopOutcome {
  if (proc === undefined) return { ok: false, why: "no process handle" };
  let why: string | undefined;
  if (proc.pid !== undefined) {
    try {
      const outcome = killTree(proc.pid);
      if (outcome.ok) return { ok: true };
      why = outcome.why;
    } catch (e) {
      // Fall through to the direct kill: a kill that throws must not stop the timeout.
      why = e instanceof Error ? e.message : String(e);
    }
  }
  try {
    proc.kill();
    return { ok: true };
  } catch (e) {
    return { ok: false, why: why ?? (e instanceof Error ? e.message : String(e)) };
  }
}

/**
 * Runs `exec` with a deadline. Output still reaches the caller's sinks as it arrives, a still-running process writes a
 * progress line every `progressMs`, and a run past the deadline is killed and returned as `timeout` with its partial
 * output, so the caller can fail loudly without ever mistaking silence for an answer.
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
  let bytes = 0;
  let stdout = "";
  let stderr = "";
  let proc: SpawnedProcess | undefined;
  let timedOut = false;
  let reported = false;
  let killed = false;
  let killError: string | undefined;
  let fire: () => void = () => {};
  const recordStop = (outcome: StopOutcome): void => {
    killed = outcome.ok || killed;
    if (!outcome.ok && outcome.why !== undefined) killError = outcome.why;
  };
  let interrupted = false;
  const cleanupSignals = stopOnSignals(() => {
    interrupted = true;
    if (reported) recordStop(stop(proc, killTree));
  });
  const deadlineHit = new Promise<"timeout">((resolve) => {
    fire = () => resolve("timeout");
  });
  const deadline = setTimeout(() => {
    timedOut = true;
    try {
      recordStop(stop(proc, killTree));
    } finally {
      fire();
    }
  }, opts.timeoutMs);
  const beat = setInterval(
    () => {
      const elapsed = Date.now() - started;
      try {
        progress(
          `dori: ${opts.label} still running after ${duration(elapsed)} (${bytes} B captured); ` +
            `timeout in ${duration(opts.timeoutMs - elapsed)}`,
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
        if (timedOut || interrupted) recordStop(stop(p, killTree));
        options?.onSpawn?.(p);
      },
      onStdout: (chunk) => {
        bytes += Buffer.byteLength(chunk, "utf8");
        stdout += chunk;
        emit(options?.onStdout, chunk);
      },
      onStderr: (chunk) => {
        bytes += Buffer.byteLength(chunk, "utf8");
        stderr += chunk;
        emit(options?.onStderr, chunk);
      },
    }),
  );
  pending.catch(() => {});
  try {
    const first = await Promise.race([
      pending.then((result) => ({ kind: "exit" as const, result })),
      deadlineHit.then(() => ({ kind: "timeout" as const })),
    ]);
    if (first.kind === "exit" && !timedOut) return { kind: "exit", result: first.result };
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
          recordStop(stop(proc, killTree));
        },
      ),
      grace,
    ]);
    clearTimeout(graceTimer);
    if (!killed && !exited && reported) recordStop(stop(proc, killTree));
    return {
      kind: "timeout",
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
    if (reported) recordStop(stop(proc, killTree));
    throw e;
  } finally {
    cleanupSignals();
    clearTimeout(deadline);
    clearInterval(beat);
  }
}
