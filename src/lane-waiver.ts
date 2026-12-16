import type { CheckGate } from "./gate.ts";
import type { Deps } from "./harness.ts";
import type { LaneReceipt, LaneWaiver } from "./store-types.ts";
import type { MergeOutcome } from "./telemetry.ts";

/** What one lane landing may do with the check gate's answer: land on green/none, land on a waiver, or refuse. */
type Landing = {
  readonly checks: "green" | "none" | "waived";
  readonly waiver?: string;
  readonly refusal?: [MergeOutcome, string];
};

/** A waiver sets aside the check gate's no-checks answer and nothing else: every other answer keeps its own refusal. */
export function landingOf(check: CheckGate, waiver: string | undefined): Landing {
  if (check.noChecks !== undefined && waiver !== undefined) return { checks: "waived", waiver };
  if (check.refusal !== undefined) return { checks: "green", refusal: check.refusal };
  return { checks: check.none ? "none" : "green" };
}

/** Writes the waiver this landing took onto the lane receipt and counts the merge decision. */
export function recordLanding(d: Deps, receipt: LaneReceipt, waiver: string | undefined, pr: string): void {
  d.usage.record({ name: "dori.merge_decided", outcome: waiver === undefined ? "merged" : "merged_waived" });
  if (waiver === undefined) return;
  const taken: LaneWaiver = { text: waiver, at: d.now(), pr };
  d.store.saveLaneReceipt({ ...receipt, waiver: taken });
}

const iso = (at: number): string => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? String(at) : date.toISOString();
};

/** One line per lane receipt that records a CI waiver, for `dori review --list` (and `dori status` lanes). */
export function waiverLines(d: Deps): string[] {
  const lines: string[] = [];
  for (const lane of d.store.lanes()) {
    let receipt: LaneReceipt | undefined;
    try {
      receipt = d.store.receipts.laneReceipts(lane.key).find((r) => r.waiver !== undefined);
    } catch {
      continue;
    }
    const waiver = receipt?.waiver;
    if (receipt === undefined || waiver === undefined) continue;
    lines.push(
      `WAIVED lane ${lane.key} tip=${receipt.tip.slice(0, 12)} pr=${waiver.pr} at=${iso(waiver.at)} ` +
        `reason=${JSON.stringify(waiver.text)}`,
    );
  }
  return lines;
}
