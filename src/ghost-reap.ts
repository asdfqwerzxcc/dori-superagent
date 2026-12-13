// The kill site of `dori sweep --reap-ghosts`: each judged ghost is proved twice here, once and then again after a seam
// that only tests use, so a shell that gained work or a terminal that appeared since the judgement is simply kept.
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

/** A complete proof read: none means the shell may still be killed now, a string is the doubt to report instead. */
async function prove(
  io: GhostIO,
  rt: SessionRuntime,
  ghost: Extract<GhostVerdict, { kind: "ghost" }>,
  live: ReadonlyMap<number, string>,
  before: ReadonlySet<string>,
): Promise<string | undefined> {
  let current: ReadonlySet<string>;
  try {
    current = new Set((await rt.list()).map((session) => session.ref.id));
  } catch (e) {
    return `terminal list unreadable (${reasonOf(e)})`;
  }
  if (!sameIds(current, before)) return "a terminal changed while reaping";
  const fresh = await io.tree();
  if (fresh === undefined) return "process table unreadable";
  if (!fresh.some((n) => n.pid === ghost.pid)) return "already gone";
  if ((childrenOf(fresh).get(ghost.pid) ?? []).length > 0) return "work appeared under it";
  if (underLive(fresh, live, ghost.pid)) return "now under a live terminal";
  const proved = io.startedAt(ghost.pid);
  return proved === null || Math.abs(proved - ghost.started) > PROOF_SLACK_MS || !io.alive(ghost.pid)
    ? "identity unproven"
    : undefined;
}

/**
 * Ends the ghosts one by one. Each one is proved twice at its own kill site - the same complete read (live terminal set,
 * process table, pid and start time) before and after the seam - so a test can change the world in between and watch the
 * second proof keep the shell.
 *
 * The residual window is what even the second proof cannot see: the microseconds between its last read and the terminate
 * syscall. In that interval the shell could gain a child, or be the shell a terminal is created around, and the terminate
 * would still land. That window is accepted, not closed: hc offers no lock shared with terminal creation or process
 * spawn, so two independent complete reads - both childless, both unnamed by any live terminal, both answering the same
 * pid and start time - are the strongest proof user mode can offer. The loss would be one shell in which work had just
 * started at that instant; the next sweep sees its core again.
 */
export async function reap(
  d: Deps,
  io: GhostIO,
  ghosts: readonly Extract<GhostVerdict, { kind: "ghost" }>[],
  rt: SessionRuntime,
  live: ReadonlyMap<number, string>,
  before: ReadonlySet<string>,
  beforeKill?: () => void | Promise<void>,
): Promise<ReapEntry[]> {
  const entries: ReapEntry[] = [];
  const sent: number[] = [];
  for (const ghost of ghosts) {
    const line = lineOf(ghost);
    const first = await prove(io, rt, ghost, live, before);
    if (first !== undefined) {
      entries.push({ ...line, outcome: "skipped", detail: first });
      continue;
    }
    await beforeKill?.();
    const second = await prove(io, rt, ghost, live, before);
    if (second !== undefined) {
      entries.push({ ...line, outcome: "skipped", detail: second });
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
