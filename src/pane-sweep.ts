// Close the panes finished work leaves behind: an idle or done agent in a lane or review worktree whose lane is
// closed (or whose review worktree has no queued review). A working agent, the lead, the duty loop and its own pane
// are never touched, and neither is a worktree the review queue still names. The hourly loop runs the same routine
// under a memory hold, capped per run (LOOP_SWEEP_LIMIT).
import { isAbsolute, relative, resolve } from "node:path";
import type { Deps } from "./harness.ts";
import { worktreeRoot } from "./lane-worktree.ts";
import { sameSession } from "./refs.ts";
import { activeJobs } from "./review-run.ts";
import type { AgentStatus, SessionInfo, SessionRef } from "./runtime/types.ts";
import type { HostLoad, Lane } from "./store-types.ts";

export const LOOP_SWEEP_LIMIT = 3;

export type SweepEntry = {
  readonly pane: string;
  readonly name: string;
  readonly why: string;
  readonly outcome: "would-close" | "closed" | "skipped" | "failed";
  readonly detail?: string;
};
export type KeptPane = { readonly pane: string; readonly why: string };
export type SweepResult = {
  readonly dryRun: boolean;
  readonly entries: readonly SweepEntry[];
  readonly kept: readonly KeptPane[];
  readonly closed: number;
  readonly deferred: number;
  readonly before: HostLoad;
  readonly after: HostLoad;
};

/** `dori start` refuses a key in one of these states and the duty loop stops nudging it: the work is over (a lost key is only retired when its retry starts). */
const CLOSED: ReadonlySet<Lane["status"]> = new Set(["done", "dropped", "lost"]);
/** Idle and done only; working, blocked, error and unknown are doubt and must keep their pane. */
const FINISHED: ReadonlySet<AgentStatus> = new Set(["idle", "done"]);

const pathKey = (p: string): string => resolve(p).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

type Target = { readonly name: string; readonly lane: Lane | undefined; readonly review: boolean };

function targetOf(d: Deps, cwd: string | undefined): Target | undefined {
  if (cwd === undefined || cwd === "") return undefined;
  const root = resolve(worktreeRoot(d));
  const rel = relative(root, resolve(cwd));
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
    const name = rel.split(/[\\/]/)[0] ?? "";
    if (name === "") return undefined;
    const key = name.toLowerCase();
    const lane = d.store.lane(name) ?? d.store.lanes().find((l) => l.key.toLowerCase() === key);
    return { name: lane?.key ?? name, lane, review: lane === undefined && key.startsWith("review-") };
  }
  // A lane may record a worktree outside the default root; its own path is the identity there.
  const lane = d.store.lanes().find((l) => l.worktree !== undefined && pathKey(l.worktree) === pathKey(cwd));
  return lane === undefined ? undefined : { name: lane.key, lane, review: false };
}

/** A running review still needs its checkout, whatever the lane record says. */
const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const queuedReview = (d: Deps, target: Target): boolean =>
  activeJobs(d.store.root).some(
    (job) =>
      (job.lane !== undefined && sameName(job.lane, target.name)) ||
      (target.lane !== undefined && job.lane !== undefined && sameName(job.lane, target.lane.key)),
  );

type Verdict = { readonly target?: Target; readonly why: string };

function judge(d: Deps, info: SessionInfo, offLimits: readonly SessionRef[]): Verdict {
  if (info.status === undefined || !FINISHED.has(info.status)) return { why: `agent ${info.status ?? "unknown"}` };
  if (offLimits.some((ref) => sameSession(ref, info.ref))) return { why: "lead, duty or own pane" };
  const target = targetOf(d, info.cwd);
  if (target === undefined) return { why: "not a lane worktree" };
  if (target.lane?.migration === true) return { why: "migration in progress" };
  if (target.lane !== undefined && !CLOSED.has(target.lane.status)) return { why: `lane ${target.lane.status}` };
  if (target.lane === undefined && !target.review) return { why: "no lane record" };
  if (queuedReview(d, target)) return { why: "queued review" };
  return {
    target,
    why: target.lane === undefined ? "review worktree, no queued review" : `lane ${target.lane.status}`,
  };
}

/** A probe right before the close: a shell where a done TUI exited is safe, a returned agent is not. */
const probeStatus = (status: AgentStatus): AgentStatus => (status === "shell" ? "done" : status);
const resumable = (status: AgentStatus): boolean =>
  status === "idle" || status === "done" || status === "shell" || status === "gone";

const reasonOf = (e: unknown): string => (e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e));

/** The command's stdout: one line per pane the sweep considered, then the counts and the memory delta. */
export function sweepLines(result: SweepResult): string[] {
  const verb = (outcome: SweepEntry["outcome"]): string =>
    outcome === "would-close"
      ? "WOULD CLOSE"
      : outcome === "closed"
        ? "CLOSED"
        : outcome === "skipped"
          ? "SKIPPED"
          : "FAILED";
  return [
    ...result.entries.map(
      (e) => `${verb(e.outcome)} ${e.pane} ${e.name} (${e.why}${e.detail === undefined ? "" : `: ${e.detail}`})`,
    ),
    `SWEEP candidates=${result.entries.length} closed=${result.closed} kept=${result.kept.length} deferred=${result.deferred} ` +
      `mem-free=${result.before.memFreePct}% (${result.before.memFreeMb} MB) -> ${result.after.memFreePct}% (${result.after.memFreeMb} MB)`,
  ];
}

/**
 * List the finished panes of lane/review worktrees and close them. Never throws on a pane it cannot close: each
 * failure is one entry, so one dead pane cannot hide the rest. `dryRun` reports the plan and closes nothing;
 * `limit` caps the closes (the loop passes LOOP_SWEEP_LIMIT) while the plan still lists every candidate.
 */
export async function sweepFinishedPanes(
  d: Deps,
  opts: { readonly dryRun?: boolean; readonly limit?: number } = {},
): Promise<SweepResult> {
  const dryRun = opts.dryRun === true;
  const before = d.host();
  const rt = d.runtimes.default;
  // An agent host has no panes to close: its sessions are agents inside one shared process.
  if (rt.kind === "omo-host") return { dryRun, entries: [], kept: [], closed: 0, deferred: 0, before, after: before };
  const self = d.runtimes.selfAny(process.env);
  const offLimits = [
    ...Object.values(d.store.roles()).flatMap((ref) => (ref === undefined ? [] : [ref])),
    ...(self === undefined ? [] : [self]),
  ];
  const entries: SweepEntry[] = [];
  const kept: KeptPane[] = [];
  const eligible: { info: SessionInfo; target: Target; why: string }[] = [];
  for (const info of await rt.list()) {
    const verdict = judge(d, info, offLimits);
    if (verdict.target === undefined) kept.push({ pane: info.ref.id, why: verdict.why });
    else eligible.push({ info, target: verdict.target, why: verdict.why });
  }
  const limit = Math.max(0, opts.limit ?? eligible.length);
  const chosen = eligible.slice(0, limit);
  for (const e of chosen) {
    const line = { pane: e.info.ref.id, name: e.target.name, why: e.why };
    if (dryRun) {
      entries.push({ ...line, outcome: "would-close" });
      continue;
    }
    try {
      // The list may be a minute old: confirm the agent is still finished and the lane or review queue still says so.
      const probe = await rt.probe(e.info.ref);
      if (!resumable(probe.status)) {
        entries.push({ ...line, outcome: "skipped", detail: `agent ${probe.status}` });
        continue;
      }
      const again = judge(
        d,
        { ...e.info, status: probeStatus(probe.status), ...(probe.cwd === undefined ? {} : { cwd: probe.cwd }) },
        offLimits,
      );
      if (again.target === undefined) {
        entries.push({ ...line, outcome: "skipped", detail: again.why });
        continue;
      }
      await rt.close(e.info.ref);
      entries.push({ ...line, outcome: "closed" });
    } catch (error) {
      entries.push({ ...line, outcome: "failed", detail: reasonOf(error) });
    }
  }
  return {
    dryRun,
    entries,
    kept,
    closed: entries.filter((e) => e.outcome === "closed").length,
    deferred: eligible.length - chosen.length,
    before,
    after: d.host(),
  };
}
