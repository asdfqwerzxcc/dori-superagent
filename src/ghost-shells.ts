// `dori sweep` grew a second target: the shells hc leaves behind. The judgement of which shell is a ghost lives in
// ghost-judge.ts; this module reads the core's terminals, applies it, ends what the operator asked it to end, and proves
// afterwards that the lead, the duty loop, an open lane's pane and a reviewer are all still live.
import { type GhostIO, type GhostVerdict, judgeShells } from "./ghost-judge.ts";
import { lineOf, reap } from "./ghost-reap.ts";
import type { Deps } from "./harness.ts";
import { pidAlive, processStartTimeMs, terminateProcess } from "./process-liveness.ts";
import { listProcessTree } from "./process-tree.ts";
import type { SessionRef, TerminalRecord } from "./runtime/types.ts";
import type { Lane } from "./store-types.ts";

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

const liveIds = (records: readonly TerminalRecord[]): Set<string> =>
  new Set(records.filter((r) => r.state === "live").map((r) => r.id));

/**
 * Reads the core's terminals, judges every shell in the OS table and (unless `dryRun`) ends the ghosts whose pid and
 * start time are proved again right before the kill. Afterwards it re-reads the live terminals and proves every protected
 * reference alive: the lead, the duty loop, an open lane's pane and a reviewer all sit there. A core whose terminals
 * cannot be read reaps nothing, and a reference that cannot be enumerated, re-read or found alive is a failure.
 */
export async function sweepGhostShells(
  d: Deps,
  opts: {
    readonly dryRun?: boolean;
    readonly io?: Partial<GhostIO>;
    readonly graceMs?: number;
    /** Test-only seam between the two kill-site proofs: a change made here must be caught by the second. */
    readonly beforeKill?: () => void | Promise<void>;
  } = {},
): Promise<GhostResult> {
  const dryRun = opts.dryRun === true;
  const notes: string[] = [];
  const refs = hcRefs(d);
  const io: GhostIO = {
    tree: opts.io?.tree ?? d.ghostIO?.tree ?? (() => listProcessTree()),
    startedAt: opts.io?.startedAt ?? d.ghostIO?.startedAt ?? processStartTimeMs,
    alive: opts.io?.alive ?? d.ghostIO?.alive ?? pidAlive,
    kill: opts.io?.kill ?? d.ghostIO?.kill ?? terminateProcess,
  };
  const empty = (lost: readonly string[], verified = 0): GhostResult => ({
    dryRun,
    entries: [],
    ghosts: 0,
    reaped: 0,
    kept: 0,
    verified,
    lost,
    notes,
  });
  const rt = d.runtimes.runtime("hc");
  if (rt.terminals === undefined) {
    notes.push("hc terminal records unavailable in this runtime");
    return empty(refs.map((ref) => ref.id));
  }
  let records: readonly TerminalRecord[];
  try {
    records = await rt.terminals();
  } catch (e) {
    notes.push(`hc terminal records unreadable (${reasonOf(e)})`);
    return empty(refs.map((ref) => ref.id));
  }
  const before = liveIds(records);
  // A live terminal with no readable pid is a hole in the protection, and one with an unreadable table cannot be judged:
  // both keep every shell. The reference check below still runs, so a sweep that cannot verify still fails.
  const hole = records.some((record) => record.state === "live" && record.pid === undefined);
  const nodes = hole ? undefined : await io.tree();
  if (hole) notes.push("a live terminal reported no pid; nothing reaped");
  else if (nodes === undefined) notes.push("process table unreadable; nothing reaped");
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
  const verdicts =
    nodes === undefined
      ? []
      : judgeShells({
          nodes,
          live,
          ended,
          self: process.pid,
          startedAt: io.startedAt,
          now: d.now(),
          ...(opts.graceMs === undefined ? {} : { graceMs: opts.graceMs }),
        });
  const ghosts = verdicts.filter((v): v is Extract<GhostVerdict, { kind: "ghost" }> => v.kind === "ghost");
  const entries = dryRun
    ? ghosts.map((ghost): GhostEntry => ({ ...lineOf(ghost), outcome: "would-reap" }))
    : await reap(d, io, ghosts, rt, live, before, opts.beforeKill);
  const reaped = entries.filter((e) => e.outcome === "reaped").length;
  let after: readonly TerminalRecord[] = records;
  let rereadFailed = false;
  if (!dryRun && reaped > 0) {
    await d.sleep?.(200);
    try {
      after = await rt.terminals();
    } catch (e) {
      rereadFailed = true;
      notes.push(`could not re-read terminals after the reap (${reasonOf(e)})`);
    }
  }
  const aliveAfter = rereadFailed ? new Set<string>() : liveIds(after);
  const lost = new Set<string>();
  // Exits 0 only when every protected reference was enumerated before, re-read after and found alive.
  if (rereadFailed) for (const id of [...before, ...refs.map((ref) => ref.id)]) lost.add(id);
  else {
    for (const ref of refs) if (!before.has(ref.id) || !aliveAfter.has(ref.id)) lost.add(ref.id);
    for (const id of before) if (!aliveAfter.has(id)) lost.add(id);
  }
  return {
    dryRun,
    entries,
    ghosts: ghosts.length,
    reaped,
    kept: verdicts.length - ghosts.length,
    verified: before.size,
    lost: [...lost],
    notes,
  };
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
