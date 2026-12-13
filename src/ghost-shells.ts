// `dori sweep` grew a second target: the shells hc leaves behind. The judgement of which shell is a ghost lives in
// ghost-judge.ts; this module reads the core's terminals, applies it, ends what the operator asked it to end, and proves
// afterwards that the lead, the duty loop, an open lane's pane and a reviewer are all still live.
import { type GhostIO, type GhostVerdict, childrenOf, judgeShells } from "./ghost-judge.ts";
import type { Deps } from "./harness.ts";
import { pidAlive, processStartTimeMs, terminateProcess } from "./process-liveness.ts";
import { listProcessTree } from "./process-tree.ts";
import type { SessionRef, TerminalRecord } from "./runtime/types.ts";
import type { Lane } from "./store-types.ts";

/** A pid proven to be the same process within this much of the snapshot's own start-time read. */
const PROOF_SLACK_MS = 1_000;
/** A terminate the OS accepted, then this long to prove the process actually left. */
const DEATH_WAIT_MS = 500;
/** `dori start` refuses these and the duty loop stops nudging them: the work is over. */
const CLOSED: ReadonlySet<Lane["status"]> = new Set(["done", "dropped", "lost"]);

export type GhostEntry = {
  readonly pid: number;
  readonly core: number;
  readonly why: string;
  readonly outcome: "would-reap" | "reaped" | "failed" | "skipped";
  readonly detail?: string;
};

export type GhostResult = {
  readonly dryRun: boolean;
  readonly entries: readonly GhostEntry[];
  readonly ghosts: number;
  readonly reaped: number;
  readonly kept: number;
  readonly verified: number;
  readonly lost: readonly string[];
  readonly notes: readonly string[];
};

const reasonOf = (e: unknown): string => (e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e));

/** The references verification holds to: both roles' loops, and every lane whose work is still open. */
const hcRefs = (d: Deps): SessionRef[] => {
  const roles = Object.values(d.store.roles()).filter((ref): ref is SessionRef => ref !== undefined);
  const lanes = d.store
    .lanes()
    .filter((lane) => !CLOSED.has(lane.status))
    .map((lane) => lane.sessionRef)
    .filter((ref): ref is SessionRef => ref !== undefined);
  // Another machine's terminal (`box/t7`) lives in that machine's core, not this one's list: it cannot be verified here.
  return [...roles, ...lanes].filter((ref) => ref.runtime === "hc" && !ref.id.includes("/"));
};

/**
 * Reads the core's terminals, judges every shell in the OS table and (unless `dryRun`) ends the ghosts whose pid and
 * start time are proved again right before the kill. Afterwards it re-reads the live terminals and reports any reference
 * that was live before and is gone: the lead, the duty loop, an open lane's pane and a reviewer all sit there. A core
 * whose terminals cannot be read reaps nothing - an unreadable record is doubt, not a licence.
 */
export async function sweepGhostShells(
  d: Deps,
  opts: { readonly dryRun?: boolean; readonly io?: Partial<GhostIO>; readonly graceMs?: number } = {},
): Promise<GhostResult> {
  const dryRun = opts.dryRun === true;
  const notes: string[] = [];
  const io: GhostIO = {
    tree: opts.io?.tree ?? d.ghostIO?.tree ?? (() => listProcessTree()),
    startedAt: opts.io?.startedAt ?? d.ghostIO?.startedAt ?? processStartTimeMs,
    alive: opts.io?.alive ?? d.ghostIO?.alive ?? pidAlive,
    kill: opts.io?.kill ?? d.ghostIO?.kill ?? terminateProcess,
  };
  const empty = (): GhostResult => ({
    dryRun,
    entries: [],
    ghosts: 0,
    reaped: 0,
    kept: 0,
    verified: 0,
    lost: [],
    notes,
  });
  const rt = d.runtimes.runtime("hc");
  if (rt.terminals === undefined) {
    notes.push("hc terminal records unavailable in this runtime");
    return empty();
  }
  let records: readonly TerminalRecord[];
  try {
    records = await rt.terminals();
  } catch (e) {
    notes.push(`hc terminal records unreadable (${reasonOf(e)}); nothing reaped`);
    return empty();
  }
  // One live terminal whose pid could not be read is a hole in the protection: any shell could be that terminal's.
  if (records.some((record) => record.state === "live" && record.pid === undefined)) {
    notes.push("a live terminal reported no pid; nothing reaped");
    return empty();
  }
  const nodes = await io.tree();
  if (nodes === undefined) {
    notes.push("process table unreadable; nothing reaped");
    return empty();
  }
  const live = new Map<number, string>();
  const ended = new Map<number, { id: string; reason?: string; createdAt?: number }>();
  for (const record of records) {
    if (record.pid === undefined) continue;
    if (record.state === "live") live.set(record.pid, record.id);
    else
      ended.set(record.pid, {
        id: record.id,
        ...(record.reason === undefined ? {} : { reason: record.reason }),
        ...(record.createdAt === undefined ? {} : { createdAt: record.createdAt }),
      });
  }
  const verdicts = judgeShells({
    nodes,
    live,
    ended,
    self: process.pid,
    startedAt: io.startedAt,
    now: d.now(),
    ...(opts.graceMs === undefined ? {} : { graceMs: opts.graceMs }),
  });
  const ghosts = verdicts.filter((v): v is Extract<GhostVerdict, { kind: "ghost" }> => v.kind === "ghost");
  const entries: GhostEntry[] = [];
  if (!dryRun) entries.push(...(await reap(d, io, ghosts)));
  else for (const ghost of ghosts) entries.push({ ...lineOf(ghost), outcome: "would-reap" });

  let after: readonly TerminalRecord[] = records;
  const reaped = entries.filter((e) => e.outcome === "reaped").length;
  if (!dryRun && reaped > 0) {
    await d.sleep?.(200);
    try {
      after = await rt.terminals();
    } catch (e) {
      notes.push(`could not re-read terminals after the reap (${reasonOf(e)})`);
    }
  }
  const aliveAfter = new Set(after.filter((r) => r.state === "live").map((r) => r.id));
  const beforeLive = new Set(records.filter((r) => r.state === "live").map((r) => r.id));
  const refs = hcRefs(d);
  for (const ref of refs)
    if (!aliveAfter.has(ref.id) && !beforeLive.has(ref.id))
      notes.push(`ref ${ref.id} is not live (it was not live before the sweep either)`);
  const checked = new Set<string>([...beforeLive, ...refs.map((ref) => ref.id)]);
  const lost = [...checked].filter((id) => beforeLive.has(id) && !aliveAfter.has(id));
  return {
    dryRun,
    entries,
    ghosts: ghosts.length,
    reaped,
    kept: verdicts.length - ghosts.length,
    verified: beforeLive.size,
    lost,
    notes,
  };
}

const lineOf = (ghost: Extract<GhostVerdict, { kind: "ghost" }>): { pid: number; core: number; why: string } => ({
  pid: ghost.pid,
  core: ghost.core,
  why: ghost.why,
});

/** Ends the ghosts one by one, each proved again from a fresh table and a fresh start-time read, then proved dead. */
async function reap(
  d: Deps,
  io: GhostIO,
  ghosts: readonly Extract<GhostVerdict, { kind: "ghost" }>[],
): Promise<GhostEntry[]> {
  const entries: GhostEntry[] = [];
  const fresh = await io.tree();
  const freshPids = new Set((fresh ?? []).map((n) => n.pid));
  const kids = childrenOf(fresh ?? []);
  const sent: number[] = [];
  for (const ghost of ghosts) {
    const line = lineOf(ghost);
    if (!freshPids.has(ghost.pid)) {
      entries.push({ ...line, outcome: "skipped", detail: "already gone" });
      continue;
    }
    if ((kids.get(ghost.pid) ?? []).length > 0) {
      entries.push({ ...line, outcome: "skipped", detail: "work appeared under it" });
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

const label = (e: GhostEntry): string => (e.outcome === "would-reap" ? "WOULD REAP" : e.outcome.toUpperCase());

/** One line per ghost, then the counts and the verification result. */
export function ghostLines(result: GhostResult): string[] {
  return [
    ...result.entries.map(
      (e) => `GHOST ${label(e)} pid=${e.pid} core=${e.core} (${e.why}${e.detail === undefined ? "" : `: ${e.detail}`})`,
    ),
    ...result.lost.map((id) => `GHOST LOST ${id}`),
    ...result.notes.map((note) => `GHOST NOTE ${note}`),
    `GHOST_SHELLS shells=${result.ghosts + result.kept} ghosts=${result.ghosts} reaped=${result.reaped} kept=${result.kept} ` +
      `verified=${result.verified} lost=${result.lost.length}${result.dryRun ? " (dry run; --reap-ghosts ends them)" : ""}`,
  ];
}
