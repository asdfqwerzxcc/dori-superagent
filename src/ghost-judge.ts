// Which shell process is a ghost of an hc terminal, decided from one process table. Kept pure: the OS facts arrive as a
// snapshot and a start-time reader, so each protection below is a fact about the table rather than a guess about the host.
import { normalizeExe, type ProcNode } from "./process-tree.ts";

/** A shell must sit this long in the table, and so must its core, before it can be called a ghost: a terminal being
 * opened or a test still setting up must never be hit. */
export const GHOST_GRACE_MS = 5 * 60_000;
/** A finished terminal is matched to its shell by the `pid` and `created_ms` pair `hc get` reports; this is the pair's slack. */
const RECORD_SLACK_MS = 120_000;
/** How far up a shell's parent chain the core is looked for (shell, console host, core). */
const MAX_HOPS = 12;

const SHELLS: ReadonlySet<string> = new Set(["powershell", "pwsh", "sh", "bash", "zsh", "dash", "ksh", "fish", "nu"]);
/** hc's own executables: `herdr-core` is the core binary, `hc` the CLI that also serves. `herdr` (no -core) is the
 * herdr server, whose panes belong to a person and are never this sweep's target. */
const CORES: ReadonlySet<string> = new Set(["hc", "herdr-core"]);

/** The process facts the judgement needs; a test injects them, a sweep reads the OS. */
export type GhostIO = {
  readonly tree: () => Promise<readonly ProcNode[] | undefined>;
  readonly startedAt: (pid: number) => number | null;
  readonly alive: (pid: number) => boolean;
  readonly kill: (pid: number) => boolean;
};

export type GhostVerdict =
  | {
      readonly kind: "ghost";
      readonly pid: number;
      readonly core: number;
      readonly why: string;
      readonly started: number;
    }
  | { readonly kind: "kept"; readonly pid: number; readonly why: string };

/** One entry per finished terminal's pid: what names it, why it ended, and when its shell was created. */
export type EndedTerminal = { readonly id: string; readonly reason?: string; readonly createdAt?: number };

export const childrenOf = (nodes: readonly ProcNode[]): Map<number, ProcNode[]> => {
  const kids = new Map<number, ProcNode[]>();
  for (const n of nodes) {
    if (n.parent === undefined) continue;
    const list = kids.get(n.parent) ?? [];
    list.push(n);
    kids.set(n.parent, list);
  }
  return kids;
};

/** The nearest hc core above `pid` in this snapshot, undefined when the shell has none (or its core already exited). */
export function coreOf(nodes: readonly ProcNode[], pid: number): number | undefined {
  const byPid = new Map(nodes.map((n) => [n.pid, n]));
  let at = byPid.get(pid)?.parent;
  for (let hop = 0; hop < MAX_HOPS && at !== undefined; hop++) {
    const parent = byPid.get(at);
    if (parent === undefined) return undefined;
    if (CORES.has(normalizeExe(parent.exe))) return parent.pid;
    at = parent.parent;
  }
  return undefined;
}

/** The pids on the caller's own parent chain, so a shell that hosts this very process is never a target. */
function ownChain(nodes: readonly ProcNode[], self: number): Set<number> {
  const byPid = new Map(nodes.map((n) => [n.pid, n]));
  const chain = new Set<number>([self]);
  let at = byPid.get(self)?.parent;
  for (let hop = 0; hop < MAX_HOPS && at !== undefined; hop++) {
    chain.add(at);
    at = byPid.get(at)?.parent;
  }
  return chain;
}

/** A live terminal owns every process below its shell: a tool call's bash is not a ghost even when it sits idle. */
function liveTrees(live: ReadonlyMap<number, string>, kids: Map<number, ProcNode[]>, own: Set<number>): Set<number> {
  const inside = new Set<number>(own);
  const walk = (pid: number, depth: number): void => {
    if (depth > MAX_HOPS) return;
    for (const child of kids.get(pid) ?? []) {
      inside.add(child.pid);
      walk(child.pid, depth + 1);
    }
  };
  for (const pid of live.keys()) walk(pid, 0);
  return inside;
}

/**
 * Which shells of this process table are ghosts. A shell is a ghost only when every fact agrees: its core is an hc core
 * (never herdr's own panes), no live terminal names it, nothing runs below it, it and its core are past the grace, and
 * its start time is readable. A finished terminal's record is the finding's receipt, never its licence: the record's
 * pid must still be the process the record was made for, so a number the OS reused is doubt and is kept.
 */
export function judgeShells(input: {
  readonly nodes: readonly ProcNode[];
  readonly live: ReadonlyMap<number, string>;
  readonly ended: ReadonlyMap<number, EndedTerminal>;
  readonly self: number;
  readonly startedAt: (pid: number) => number | null;
  readonly now: number;
  readonly graceMs?: number;
}): GhostVerdict[] {
  const { nodes, live, ended, startedAt, now } = input;
  const grace = input.graceMs ?? GHOST_GRACE_MS;
  const kids = childrenOf(nodes);
  const own = ownChain(nodes, input.self);
  const inside = liveTrees(live, kids, own);
  const verdicts: GhostVerdict[] = [];
  for (const node of nodes) {
    if (!SHELLS.has(normalizeExe(node.exe))) continue;
    const core = coreOf(nodes, node.pid);
    if (core === undefined) continue;
    const keep = (why: string): void => void verdicts.push({ kind: "kept", pid: node.pid, why });
    if (inside.has(node.pid)) {
      keep(own.has(node.pid) ? "the sweep's own shell" : "inside a live terminal");
      continue;
    }
    const named = live.get(node.pid);
    if (named !== undefined) {
      keep(`live terminal ${named}`);
      continue;
    }
    if ((kids.get(node.pid) ?? []).length > 0) {
      keep("work running under it");
      continue;
    }
    const started = startedAt(node.pid);
    if (started === null) {
      keep("start time unreadable");
      continue;
    }
    const coreStarted = startedAt(core);
    if (coreStarted === null) {
      keep("core start time unreadable");
      continue;
    }
    if (now - started < grace || now - coreStarted < grace) {
      keep("younger than the grace");
      continue;
    }
    const record = ended.get(node.pid);
    if (record === undefined) {
      verdicts.push({ kind: "ghost", pid: node.pid, core, why: "no terminal record in this core", started });
      continue;
    }
    if (record.createdAt !== undefined && Math.abs(started - record.createdAt) > RECORD_SLACK_MS) {
      keep(`pid reused since terminal ${record.id} ended`);
      continue;
    }
    verdicts.push({
      kind: "ghost",
      pid: node.pid,
      core,
      why: `finished terminal ${record.id}${record.reason === undefined ? "" : ` (${record.reason})`}`,
      started,
    });
  }
  return verdicts;
}
