// A wedged lane is told from an idle one or a normally long tool call by three facts holding together: the agent's
// own transcript has not been written for WEDGE_SILENT_MS, no non-agent child process runs under its pane, and the
// pane's turn state has been frozen for WEDGE_SILENT_MS. Screen text alone is never a wedge.

import type { DutyEvent } from "./duty.ts";
import type { Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { recordTranscript } from "./lane-transcript.ts";
import { readPaneDigest } from "./lane-watch.ts";
import type { Proc } from "./lead-process-list.ts";
import type { AgentStatus, Probe } from "./runtime/types.ts";
import type { Lane, LaneWedge } from "./store-types.ts";

export const WEDGE_SILENT_MS = 10 * 60_000;

const AGENT_COMMAND =
  /omo-ai[\\/]|@code-yeongyu[\\/]senpi|senpi[\\/]dist[\\/]bundle|(?:^|[\\/\s"'])omo\.js(?:\s|$|["'])/i;

function baseName(command: string): string {
  const norm = command.replaceAll("\\", "/");
  const first = norm.split(/["'\s]+/).filter(Boolean)[0] ?? "";
  return (
    first
      .split("/")
      .at(-1)
      ?.replace(/\.exe$/, "") ?? ""
  );
}

function isAgentStack(command: string, agent: string | undefined): boolean {
  if (AGENT_COMMAND.test(command.replaceAll("\\", "/"))) return true;
  const agentBase = agent === undefined ? "" : baseName(agent);
  return agentBase !== "" && baseName(command) === agentBase;
}

export type ChildCheck =
  | { readonly ok: true; readonly children: readonly Proc[] }
  | { readonly ok: false; readonly why: string };

/** Non-agent descendants of the pane's foreground/agent process: work actually running in the lane's checkout. */
export function worktreeChildren(procs: readonly Proc[] | undefined, probe: Probe): ChildCheck {
  if (procs === undefined) return { ok: false, why: "process table unreadable" };
  const root = probe.foreground?.[0]?.pid ?? probe.rootPid;
  if (root === undefined) return { ok: false, why: "pane process id unreadable" };
  if (!procs.some((proc) => proc.pid === root)) return { ok: false, why: "pane process not in table" };
  const kids = new Map<number, Proc[]>();
  for (const proc of procs) {
    if (proc.parent === undefined) continue;
    const list = kids.get(proc.parent);
    if (list === undefined) kids.set(proc.parent, [proc]);
    else list.push(proc);
  }
  const children: Proc[] = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const child of kids.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      if (!isAgentStack(child.command, probe.agent)) children.push(child);
    }
  }
  return { ok: true, children };
}

export type WedgeSignals = {
  readonly now: number;
  readonly status: AgentStatus;
  readonly screen?: string | undefined;
  readonly turn?: number | undefined;
  readonly transcriptAt?: number | undefined;
  readonly children?: number | undefined;
};

export type WedgeDecision = {
  readonly wedged: boolean;
  readonly alert: boolean;
  readonly state?: LaneWedge;
  readonly detail?: string;
};

export function judgeWedge(prev: LaneWedge | undefined, s: WedgeSignals): WedgeDecision {
  let state: LaneWedge | undefined;
  if (s.screen !== undefined) {
    const same = prev !== undefined && prev.screen === s.screen && prev.turn === s.turn;
    state = same
      ? { ...prev }
      : { movedAt: s.now, screen: s.screen, ...(s.turn === undefined ? {} : { turn: s.turn }) };
  } else if (prev !== undefined) state = { ...prev };
  const silentFor = s.transcriptAt === undefined ? undefined : s.now - s.transcriptAt;
  const frozenFor = state === undefined ? undefined : s.now - state.movedAt;
  const wedged =
    s.status === "working" &&
    s.screen !== undefined &&
    silentFor !== undefined &&
    silentFor >= WEDGE_SILENT_MS &&
    frozenFor !== undefined &&
    frozenFor >= WEDGE_SILENT_MS &&
    s.children === 0;
  const alert = wedged && state?.alertedAt === undefined;
  if (state !== undefined) {
    if (wedged && alert) state.alertedAt = s.now;
    if (!wedged && state.alertedAt !== undefined) delete state.alertedAt;
  }
  if (!wedged) return { wedged: false, alert: false, ...(state === undefined ? {} : { state }) };
  const minutes = Math.floor((silentFor ?? 0) / 60_000);
  return {
    wedged: true,
    alert,
    ...(state === undefined ? {} : { state }),
    detail: `transcript silent ${minutes} min, no worktree child process, pane turn frozen`,
  };
}

export type ProcessSource = () => Promise<readonly Proc[] | undefined>;

export function processSource(d: Deps): ProcessSource {
  let pending: Promise<readonly Proc[] | undefined> | undefined;
  return () =>
    (pending ??= d.processes === undefined ? Promise.resolve(undefined) : d.processes().catch(() => undefined));
}

export type WedgeCheck = { readonly wedged: boolean; readonly alert: boolean; readonly event?: DutyEvent };

export async function checkWedge(
  d: Deps,
  lane: Lane,
  probe: Probe,
  now: number,
  procs: ProcessSource,
): Promise<WedgeCheck> {
  const screen = await readPaneDigest(d, lane);
  const current = d.store.lane(lane.key);
  if (
    current === undefined ||
    current.migration === true ||
    current.sessionRef.id !== lane.sessionRef.id ||
    (current.status !== "working" && current.status !== "waiting" && current.status !== "ready")
  )
    return { wedged: false, alert: false };
  const snapshot = JSON.stringify(current);
  const transcriptChanged = recordTranscript(d, current);
  const prev = current.wedge;
  const silence = current.lastTranscriptAt === undefined ? undefined : now - current.lastTranscriptAt;
  const frozen =
    prev !== undefined &&
    screen !== undefined &&
    prev.screen === screen &&
    prev.turn === probe.turn &&
    now - prev.movedAt >= WEDGE_SILENT_MS;
  const candidate = probe.status === "working" && silence !== undefined && silence >= WEDGE_SILENT_MS && frozen;
  let children: number | undefined;
  if (candidate) {
    const table = await procs();
    const fresh = d.store.lane(lane.key);
    // Any concurrent write to the lane record during the process-table await makes this tick's snapshot stale.
    if (fresh === undefined || JSON.stringify(fresh) !== snapshot) return { wedged: false, alert: false };
    const check = worktreeChildren(table, probe);
    children = check.ok ? check.children.length : undefined;
  }
  const decision = judgeWedge(prev, {
    now,
    status: probe.status,
    ...(screen === undefined ? {} : { screen }),
    ...(probe.turn === undefined ? {} : { turn: probe.turn }),
    ...(current.lastTranscriptAt === undefined ? {} : { transcriptAt: current.lastTranscriptAt }),
    ...(children === undefined ? {} : { children }),
  });
  let dirty = transcriptChanged;
  if (decision.state !== undefined && JSON.stringify(decision.state) !== JSON.stringify(prev ?? null)) {
    current.wedge = decision.state;
    dirty = true;
  }
  if (!decision.wedged) {
    if (dirty) d.store.saveLane(current);
    return { wedged: false, alert: false };
  }
  if (!decision.alert) {
    if (dirty) d.store.saveLane(current);
    return { wedged: true, alert: false };
  }
  const detail = decision.detail ?? "wedge signal";
  current.log.push({ at: now, kind: "wedged", text: detail });
  d.store.saveLane(current);
  await tellLead(
    d,
    `[WEDGED ${current.key}] agent loop wedged: ${detail}. Close and replace it: dori recover ${current.key} (see docs/session-wedge.md)`,
    "duty",
  );
  return { wedged: true, alert: true, event: { lane: current.key, action: "wedged", detail } };
}
