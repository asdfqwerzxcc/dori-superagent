// Process identity shared by the receipt locks and the review queue: a pid alone is never evidence that it is still
// the process a record named. These helpers read the OS creation time, so a reused pid fails the identity check.

import { hostname } from "node:os";
import { pidAlive, processStartTimeMs } from "./process-liveness.ts";

export const HOSTNAME = hostname();

export { pidAlive };

/** OS process creation time in Unix ms, or null when it cannot be read (identity checks fail closed). */
export const readProcessStartTime = processStartTimeMs;

let ownStartTime: number | null | undefined;
/** The current process's start time never changes; a foreign pid is re-read every time so reuse cannot be cached. */
export const processStartTime = (pid: number): number | null => {
  if (pid !== process.pid) return readProcessStartTime(pid);
  if (ownStartTime === undefined) ownStartTime = readProcessStartTime(pid);
  return ownStartTime;
};

/**
 * True when `pid` is alive and is the process that started at `startedAt` (null: no start was recorded, the pid is all
 * the evidence). An unreadable start time is doubt and counts as the same process: a wrong takeover costs more here
 * than a stale refusal.
 */
export function sameProcess(pid: number, startedAt: number | null, slackMs = 10_000): boolean {
  if (!pidAlive(pid)) return false;
  if (startedAt === null) return true;
  const started = processStartTime(pid);
  return started === null || Math.abs(started - startedAt) <= slackMs;
}
