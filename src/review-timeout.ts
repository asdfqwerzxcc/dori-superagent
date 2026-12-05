// What a stopped reviewer reports: which guard ended it, what it was doing, and whether anything was left running.

import { duration } from "./review-run.ts";

export type ReviewTimeout = {
  readonly kind: "timeout";
  /** `timeout` at the total deadline, `stalled` after the reviewer went silent. */
  readonly stopReason: "timeout" | "stalled";
  /** Milliseconds since the last stdout or stderr byte when it stopped. */
  readonly lastOutputAgeMs: number;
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

/** One sentence for the caller's error: which stop happened, with the budget and whether anything was left running. */
export function timeoutReason(name: string, out: ReviewTimeout, deadlineMs: number, remainingMs: number): string {
  const budget = `deadline ${duration(deadlineMs)}, ${duration(Math.max(0, remainingMs))} left`;
  const stopped =
    out.stopReason === "stalled" ? `went silent for ${duration(out.lastOutputAgeMs)}` : "hit the deadline";
  if (!out.spawned)
    return `the review deadline was already exhausted before the ${name} started (${budget}); nothing was spawned and no receipt was written`;
  if (!out.reported)
    return `the ${name} ${stopped} before reporting a process (${budget}); it is recorded BLOCK with the diff unverified`;
  const how = out.killed
    ? "killed it"
    : out.exited
      ? "it exited during the kill grace"
      : `the kill failed, so it may still be running${out.killError === undefined ? "" : ` (${out.killError})`}`;
  const base =
    out.stopReason === "stalled"
      ? `the ${name} stalled after ${duration(out.elapsedMs)} with no new output for ${duration(out.lastOutputAgeMs)}`
      : `the ${name} timed out after ${duration(out.elapsedMs)}`;
  const empty = out.stdout === "" ? "; it produced no output at all (0 B) — treat as unverified" : "";
  return `${base} with ${out.bytes} B captured (${budget}); ${how}; the review is recorded BLOCK${empty}`;
}
