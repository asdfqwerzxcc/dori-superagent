// The kill site of `dori sweep --reap-ghosts`: each judged ghost is proved again here, at the last moment before the one
// syscall that ends it, so a shell that gained work or a terminal that appeared since the judgement is simply kept.
import { type GhostIO, type GhostVerdict, childrenOf } from "./ghost-judge.ts";
import type { Deps } from "./harness.ts";
import type { ProcNode } from "./process-tree.ts";
import type { SessionRuntime } from "./runtime/types.ts";

/** A pid proven to be the same process within this much of the snapshot's own start-time read. */
const PROOF_SLACK_MS = 1_000;
/** A terminate the OS accepted, then this long to prove the process actually left. */
const DEATH_WAIT_MS = 500;
/** How far up a shell's chain a live terminal's root is looked for at the kill site. */
const ANCESTOR_HOPS = 12;

export type ReapEntry = {
  readonly pid: number;
  readonly core: number;
  readonly why: string;
  readonly outcome: "reaped" | "failed" | "skipped";
  readonly detail?: string;
};

const reasonOf = (e: unknown): string => (e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e));

export const lineOf = (
  ghost: Extract<GhostVerdict, { kind: "ghost" }>,
): { pid: number; core: number; why: string } => ({
  pid: ghost.pid,
  core: ghost.core,
  why: ghost.why,
});

/** Whether a live terminal's shell is above `pid` in this table: then the shell is inside a person's pane, not a ghost. */
function underLive(nodes: readonly ProcNode[], live: ReadonlyMap<number, string>, pid: number): boolean {
  const byPid = new Map(nodes.map((n) => [n.pid, n]));
  let at = byPid.get(pid)?.parent;
  for (let hop = 0; hop < ANCESTOR_HOPS && at !== undefined; hop++) {
    if (live.has(at)) return true;
    at = byPid.get(at)?.parent;
  }
  return false;
}

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((id) => b.has(id));

/**
 * Ends the ghosts one by one. Each one is proved again at its own kill site: the core's live terminals must be exactly
 * the set the judgement saw (a terminal that appeared is doubt), the table must still show no child and no live terminal
 * above it, and its pid must still answer with the start time it had. The remaining window is one syscall wide - between
 * those reads and TerminateProcess - which no user-mode check can close; every doubt aborts this one shell, never the run.
 */
export async function reap(
  d: Deps,
  io: GhostIO,
  ghosts: readonly Extract<GhostVerdict, { kind: "ghost" }>[],
  rt: SessionRuntime,
  live: ReadonlyMap<number, string>,
  before: ReadonlySet<string>,
): Promise<ReapEntry[]> {
  const entries: ReapEntry[] = [];
  const sent: number[] = [];
  for (const ghost of ghosts) {
    const line = lineOf(ghost);
    let current: ReadonlySet<string>;
    try {
      current = new Set((await rt.list()).map((session) => session.ref.id));
    } catch (e) {
      entries.push({ ...line, outcome: "skipped", detail: `terminal list unreadable (${reasonOf(e)})` });
      continue;
    }
    if (!sameIds(current, before)) {
      entries.push({ ...line, outcome: "skipped", detail: "a terminal changed while reaping" });
      continue;
    }
    const fresh = await io.tree();
    if (fresh === undefined) {
      entries.push({ ...line, outcome: "skipped", detail: "process table unreadable" });
      continue;
    }
    const freshPids = new Set(fresh.map((n) => n.pid));
    if (!freshPids.has(ghost.pid)) {
      entries.push({ ...line, outcome: "skipped", detail: "already gone" });
      continue;
    }
    if ((childrenOf(fresh).get(ghost.pid) ?? []).length > 0) {
      entries.push({ ...line, outcome: "skipped", detail: "work appeared under it" });
      continue;
    }
    if (underLive(fresh, live, ghost.pid)) {
      entries.push({ ...line, outcome: "skipped", detail: "now under a live terminal" });
      continue;
    }
    const proved = io.startedAt(ghost.pid);
    if (proved === null || Math.abs(proved - ghost.started) > PROOF_SLACK_MS || !io.alive(ghost.pid)) {
      entries.push({ ...line, outcome: "skipped", detail: "identity unproven" });
      continue;
    }
    try {
      if (!io.kill(ghost.pid)) {
        entries.push({ ...line, outcome: "failed", detail: "the OS refused the terminate" });
        continue;
      }
      entries.push({ ...line, outcome: "reaped" });
      sent.push(ghost.pid);
    } catch (e) {
      entries.push({ ...line, outcome: "failed", detail: reasonOf(e) });
    }
  }
  if (sent.length === 0) return entries;
  await d.sleep?.(DEATH_WAIT_MS);
  return entries.map((entry) =>
    entry.outcome === "reaped" && sent.includes(entry.pid) && io.alive(entry.pid)
      ? { ...entry, outcome: "failed" as const, detail: "still alive after the terminate" }
      : entry,
  );
}
