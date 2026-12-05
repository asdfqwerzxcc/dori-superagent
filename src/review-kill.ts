// One reviewer's process tree: execReview starts the reviewer as its own process group on POSIX (`group`), so the
// group kill reaches every child; the legacy `--legacy-kill` path used the same assumption. On Windows `taskkill /T`
// walks the tree.

import { execFileSync } from "node:child_process";
import { pidAlive } from "./process-identity.ts";
import type { SpawnedProcess } from "./runtime/exec.ts";

/** Whether the tree kill landed. A failure must keep the recorded identity so a later legacy pass can retry it. */
export type KillOutcome = { readonly ok: true } | { readonly ok: false; readonly why: string };

const reasonOf = (e: unknown): string => {
  const text = (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "kill failed";
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
};

/**
 * Kills `pid` and every process it started. A taskkill that reports failure for a process already gone is a success;
 * every other failure is returned so the caller can keep the marker and say so.
 */
export function killReviewTree(pid: number | undefined): KillOutcome {
  const target = pid;
  let why: string | undefined;
  if (target !== undefined && Number.isInteger(target) && target > 0) {
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/PID", String(target), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch (e) {
        why = reasonOf(e);
      }
    } else {
      try {
        process.kill(-target, "SIGKILL");
      } catch {
        try {
          process.kill(target, "SIGKILL");
        } catch (e) {
          why = reasonOf(e);
        }
      }
    }
  }
  if (why !== undefined && target !== undefined && !pidAlive(target)) return { ok: true };
  return why === undefined ? { ok: true } : { ok: false, why };
}

/** Stops one reviewer tree; injectable so a test can make the kill itself fail. */
export type KillTree = (pid: number) => { readonly ok: boolean; readonly why?: string };

export type StopOutcome = { readonly ok: boolean; readonly why?: string };

/** Ends the reviewer and the tree it started; never throws, so a failing kill cannot stop the timeout. */
export function stopReviewer(proc: SpawnedProcess | undefined, killTree: KillTree): StopOutcome {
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
