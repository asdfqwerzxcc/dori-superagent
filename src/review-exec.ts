// One reviewer process under a deadline: progress lines while it runs, a tree kill at the deadline, and a timeout
// result instead of a promise that may never settle. A timeout is not a verdict, so the caller writes no receipt.

import { duration, REVIEW_PROGRESS_MS } from "./review-run.ts";
import { killReviewTree } from "./review-kill.ts";
import type { Exec, ExecOptions, ExecResult, SpawnedProcess } from "./runtime/exec.ts";

/** How long a killed reviewer gets to report its exit; the timeout stands whether or not it does. */
const KILL_GRACE_MS = 250;
/** The default deadline for the built-in reviewer: long enough for one large diff, short enough to fail a stalled call. */
export const REVIEW_DEADLINE_MS = 600_000;

/** `DORI_REVIEW_TIMEOUT_MS` when set to a positive number, else the 10-minute default. */
export function reviewTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const ms = Number(env["DORI_REVIEW_TIMEOUT_MS"]);
  return Number.isFinite(ms) && ms >= 1 ? ms : REVIEW_DEADLINE_MS;
}

export type ReviewExecOutcome =
  | { readonly kind: "exit"; readonly result: ExecResult }
  | {
      readonly kind: "timeout";
      readonly elapsedMs: number;
      readonly bytes: number;
      readonly stdout: string;
      readonly stderr: string;
    };

export type ReviewExecOptions = {
  /** Milliseconds until the kill; zero or less reports a timeout without spawning. */
  readonly timeoutMs: number;
  /** Named in every progress line, e.g. `review o/r#17 at bed03f5f`. */
  readonly label: string;
  readonly progressMs?: number;
  /** Progress sink; defaults to one stderr line per tick. Tests collect these instead of capturing stderr. */
  readonly onProgress?: (line: string) => void;
};

/** Ends the reviewer and the tree it started, so a re-exec'd child cannot outlive the deadline. */
function stop(proc: SpawnedProcess | undefined): void {
  if (proc === undefined) return;
  const killed = proc.pid === undefined ? { ok: false as const, why: "no pid" } : killReviewTree(proc.pid);
  if (killed.ok) return;
  try {
    proc.kill();
  } catch {
    // Already gone: the timeout is reported either way.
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
  if (opts.timeoutMs <= 0) return { kind: "timeout", elapsedMs: 0, bytes: 0, stdout: "", stderr: "" };
  const started = Date.now();
  const progress = opts.onProgress ?? ((line: string) => process.stderr.write(`${line}\n`));
  let bytes = 0;
  let stdout = "";
  let stderr = "";
  let proc: SpawnedProcess | undefined;
  let timedOut = false;
  let fire: () => void = () => {};
  const deadlineHit = new Promise<"timeout">((resolve) => {
    fire = () => resolve("timeout");
  });
  const deadline = setTimeout(() => {
    timedOut = true;
    stop(proc);
    fire();
  }, opts.timeoutMs);
  const beat = setInterval(
    () => {
      const elapsed = Date.now() - started;
      progress(
        `dori: ${opts.label} still running after ${duration(elapsed)} (${bytes} B captured); ` +
          `timeout in ${duration(opts.timeoutMs - elapsed)}`,
      );
    },
    Math.max(1, opts.progressMs ?? REVIEW_PROGRESS_MS),
  );
  beat.unref?.();
  const pending = Promise.resolve().then(() =>
    exec(cmd, argv, {
      ...options,
      onSpawn: (p) => {
        proc = p;
        if (timedOut) stop(p);
        options?.onSpawn?.(p);
      },
      onStdout: (chunk) => {
        bytes += Buffer.byteLength(chunk, "utf8");
        stdout += chunk;
        options?.onStdout?.(chunk);
      },
      onStderr: (chunk) => {
        bytes += Buffer.byteLength(chunk, "utf8");
        stderr += chunk;
        options?.onStderr?.(chunk);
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
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<undefined>((resolve) => {
      graceTimer = setTimeout(() => resolve(undefined), KILL_GRACE_MS);
    });
    await Promise.race([
      pending.then(
        () => undefined,
        () => undefined,
      ),
      grace,
    ]);
    clearTimeout(graceTimer);
    return { kind: "timeout", elapsedMs: Date.now() - started, bytes, stdout, stderr };
  } finally {
    clearTimeout(deadline);
    clearInterval(beat);
  }
}
