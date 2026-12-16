// The lane table of `dori status`: one pane snapshot for every lane instead of a probe per lane, and closed history read
// from its records only. A lane whose pane is gone is named STALE, never silently left in the list.

import type { Deps } from "./harness.ts";
import { reviewLabel } from "./lane-gate.ts";
import { worktreeMismatch } from "./lane-worktree.ts";
import { refText } from "./refs.ts";
import { reviewJobFor } from "./review-queue.ts";
import type { RuntimeKind, SessionInfo, SessionRef } from "./runtime/types.ts";
import type { Lane } from "./store-types.ts";

export type LaneStatusOptions = { readonly all?: boolean };

/** Closed lanes printed before one summary line; `--all` prints every record. */
export const CLOSED_LANE_ROWS = 30;

const isClosed = (lane: Lane): boolean => lane.status === "done" || lane.status === "dropped";

/**
 * Runtimes whose `list` names every live session, so an absent one is gone. omo-host lists only live sessions and parks
 * the rest (its `state` verb resumes them), and a parked session is not gone: for it, absence is doubt.
 */
const LISTED_RUNTIMES: ReadonlySet<RuntimeKind> = new Set(["herdr", "hc"]);

export type LaneRows = { readonly open: readonly Lane[]; readonly closed: readonly Lane[]; readonly hidden: number };

/** Every open lane, then the most recently active closed ones (`all`: every closed one) and how many were left out. */
export function planLaneRows(lanes: readonly Lane[], all = false): LaneRows {
  const newestFirst = (a: Lane, b: Lane): number => b.lastActivityAt - a.lastActivityAt || a.key.localeCompare(b.key);
  const open = lanes.filter((lane) => !isClosed(lane));
  const closed = lanes.filter(isClosed).sort(newestFirst);
  const shown = all ? closed : closed.slice(0, CLOSED_LANE_ROWS);
  return { open, closed: shown, hidden: closed.length - shown.length };
}

/** The panes one runtime reports, read once per run; undefined when that runtime did not answer. */
type Snapshot = { readonly panes: ReadonlyMap<string, SessionInfo> } | undefined;
function snapshotsOf(d: Deps): (ref: SessionRef) => Promise<Snapshot> {
  const cache = new Map<RuntimeKind, Promise<Snapshot>>();
  return (ref) => {
    let asked = cache.get(ref.runtime);
    if (asked === undefined) {
      asked = d.runtimes
        .for(ref)
        .list()
        .then(
          (rows): Snapshot => ({ panes: new Map(rows.map((row) => [row.ref.id, row])) }),
          (): Snapshot => undefined,
        );
      cache.set(ref.runtime, asked);
    }
    return asked;
  };
}

/**
 * The review column of a closed lane, from its record and receipts only: a lane that is done or dropped can never take
 * a new review, so the receipt pinned to its recorded tip is the whole answer, and a closed lane costs no git call.
 */
export function closedReviewLabel(d: Deps, lane: Lane): string {
  const tip = lane.tipSha;
  if (lane.baseSha === undefined || tip === undefined) return "no receipt";
  try {
    const exact = d.store.receipts.laneReceipts(lane.key).find((receipt) => receipt.tip === tip);
    if (exact !== undefined) {
      if (exact.waiver !== undefined) return "waived";
      return exact.verdict === "CLEAR" ? "reviewed" : exact.verdict;
    }
    const job = reviewJobFor(d.store.root, lane.key, tip);
    if (job === "corrupt") return "unreadable";
    return job === undefined ? "no receipt" : "queued";
  } catch {
    // A receipt file that does not parse, or a key the receipt rule refuses: the column is doubt, never a crash. It is
    // the contract reviewLabel keeps, so one damaged receipt cannot cost the whole table.
    return "unreadable";
  }
}

const rowLine = (d: Deps, lane: Lane, review: string): string => {
  const last = lane.log.at(-1);
  const age = Math.round((d.now() - lane.lastActivityAt) / 60_000);
  return (
    `${lane.key.padEnd(24)} ${lane.status.padEnd(8)} ${lane.sessionRef.runtime.padEnd(5)} ` +
    `${refText(lane.sessionRef).padEnd(14)} review=${review.padEnd(10)} active ${age}m ago  ` +
    `${last ? `${last.kind}: ${last.text.slice(0, 60)}` : ""}`
  );
};

/**
 * The lane table in print order. An open lane keeps its full review label and is placed from the one snapshot; a closed
 * lane is a record read, so it takes no subprocess at all.
 */
export async function laneStatusLines(
  d: Deps,
  lanes: readonly Lane[],
  opts: LaneStatusOptions = {},
): Promise<string[]> {
  const lines: string[] = [];
  const rows = planLaneRows(lanes, opts.all === true);
  const snapshot = snapshotsOf(d);
  for (const lane of rows.open) {
    lines.push(rowLine(d, lane, await reviewLabel(d, lane)));
    const panes = await snapshot(lane.sessionRef);
    if (panes === undefined) {
      lines.push(`UNVERIFIED ${lane.key}=${refText(lane.sessionRef)}: its runtime did not answer`);
      continue;
    }
    const pane = panes.panes.get(lane.sessionRef.id);
    if (pane === undefined && lane.machine !== undefined) {
      // Remote terminals are not in the hub's local snapshot; one probe of `<machine>/tN` is their liveness read.
      let probeFailed = false;
      let live = false;
      try {
        live = (await d.runtimes.for(lane.sessionRef).probe(lane.sessionRef)).status !== "gone";
      } catch {
        probeFailed = true;
      }
      if (probeFailed) lines.push(`UNREACHABLE ${lane.key}=${refText(lane.sessionRef)}: machine did not answer`);
      else if (!live) lines.push(`STALE ${lane.key}=${refText(lane.sessionRef)}: pane not found`);
      continue;
    }
    if (pane === undefined) {
      if (!LISTED_RUNTIMES.has(lane.sessionRef.runtime)) {
        lines.push(`UNVERIFIED ${lane.key}=${refText(lane.sessionRef)}: not listed (a parked session is not gone)`);
        continue;
      }
      lines.push(`STALE ${lane.key}=${refText(lane.sessionRef)}: pane not found`);
      continue;
    }
    const mismatch = worktreeMismatch(pane.cwd, lane);
    if (mismatch !== undefined) lines.push(`MISMATCH ${lane.key}: ${mismatch}`);
  }
  for (const lane of rows.closed) lines.push(rowLine(d, lane, closedReviewLabel(d, lane)));
  if (rows.hidden > 0) lines.push(`... ${rows.hidden} older closed lanes; dori status --all shows the full list`);
  return lines;
}
