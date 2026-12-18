import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { failureDetail } from "./delivery.ts";
import { runDutyCleanup } from "./duty-cleanup.ts";
import { sweepGhostShells } from "./ghost-shells.ts";
import type { Deps } from "./harness.ts";
import { readJson, writeJson } from "./json-file.ts";
import { cleanupReviewSandbox, sweepReviewSandboxOrphans, unrecordedSandboxes } from "./review-sandbox.ts";

export const SWEEP_MARKER = join("state", "duty", "sweep.json");
export const SWEEP_INTERVAL_MS = 60 * 60_000;

type Marker = { readonly last: number };
export type DutySweepEvent = { action: "duty-sweep"; detail: string };
export type DutyMaintenanceEvent =
  | DutySweepEvent
  | { action: "cleanup" | "cleanup-failed" | "duty-sweep-failed"; detail: string };

const reasonOf = (e: unknown): string => {
  const text = e instanceof Error ? e.message : String(e);
  return text.split(/\r?\n/)[0] ?? text;
};

type SandboxSweep = {
  readonly orphansAttempted: number;
  readonly orphansRemoved: number;
  readonly orphansRemaining: number;
  readonly unrecordedFound: number;
  readonly unrecordedRemoved: number;
  readonly unrecordedRemaining: number;
};

function sweepSandboxes(root: string): SandboxSweep {
  const result = sweepReviewSandboxOrphans(root);
  const leftovers = unrecordedSandboxes(root);
  let unrecordedRemoved = 0;
  for (const path of leftovers) if (cleanupReviewSandbox(root, path, "sweep").removed) unrecordedRemoved++;
  return {
    orphansAttempted: result.attempted,
    orphansRemoved: result.removed,
    orphansRemaining: result.remaining,
    unrecordedFound: leftovers.length,
    unrecordedRemoved,
    unrecordedRemaining: leftovers.length - unrecordedRemoved,
  };
}

/**
 * The duty loop's hourly sweep: reaps hc ghost shells and removes recorded and unrecorded review sandbox leftovers once
 * per hour. A failure in either sweep is reported in the single summary line and never holds the marker or the pass back.
 */
export async function runDutySweep(d: Deps): Promise<DutySweepEvent | undefined> {
  const now = d.now();
  const marker = join(d.store.root, SWEEP_MARKER);
  const last = readJson<Marker>(marker)?.last;
  if (typeof last === "number" && now - last < SWEEP_INTERVAL_MS) return undefined;

  let ghostDetail: string;
  let noteworthy = false;
  try {
    const g = await sweepGhostShells(d, { dryRun: false });
    const skipped = g.entries.filter((e) => e.outcome === "skipped").length;
    const failed = g.entries.filter((e) => e.outcome === "failed").length;
    ghostDetail =
      `ghosts=${g.ghosts} reaped=${g.reaped} kept=${g.kept} skipped=${skipped} failed=${failed} ` +
      `verified=${g.verified} lost=${g.lost.length}`;
    if (g.notes.length > 0) ghostDetail += ` notes=${g.notes.join(" | ")}`;
    if (g.ghosts > 0 || g.reaped > 0 || g.lost.length > 0 || g.notes.length > 0) noteworthy = true;
  } catch (e) {
    ghostDetail = `ghosts_error=${reasonOf(e)}`;
    noteworthy = true;
  }

  let sandboxDetail: string;
  try {
    const s = sweepSandboxes(d.store.root);
    sandboxDetail =
      `orphans_attempted=${s.orphansAttempted} orphans_removed=${s.orphansRemoved} ` +
      `orphans_remaining=${s.orphansRemaining} unrecorded_found=${s.unrecordedFound} ` +
      `unrecorded_removed=${s.unrecordedRemoved} unrecorded_remaining=${s.unrecordedRemaining}`;
    if (s.orphansRemoved > 0 || s.orphansRemaining > 0 || s.unrecordedFound > 0) noteworthy = true;
  } catch (e) {
    sandboxDetail = `sandboxes_error=${reasonOf(e)}`;
    noteworthy = true;
  }

  mkdirSync(dirname(marker), { recursive: true });
  writeJson(marker, { last: now });
  if (!noteworthy) return undefined;
  return { action: "duty-sweep", detail: `${ghostDetail}; ${sandboxDetail}` };
}

export async function runDutyMaintenance(d: Deps): Promise<DutyMaintenanceEvent[]> {
  const events: DutyMaintenanceEvent[] = [];
  try {
    const cleaned = runDutyCleanup(d);
    if (cleaned !== undefined) events.push(cleaned);
  } catch (e) {
    events.push({ action: "cleanup-failed", detail: failureDetail(e) });
  }
  try {
    const swept = await runDutySweep(d);
    if (swept !== undefined) events.push(swept);
  } catch (e) {
    events.push({ action: "duty-sweep-failed", detail: failureDetail(e) });
  }
  return events;
}
