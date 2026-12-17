import { join } from "node:path";
import { type Args, one } from "./cli-args.ts";
import {
  applyCleanup,
  cleanupRoots,
  formatBytes,
  planCleanup,
  REPORT_MAX_BYTES,
  REPORTS_DAYS,
  SCRATCH_DAYS,
} from "./cleanup.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";

const daysFlag = (a: Args, name: string, fallback: number): number => {
  const given = one(a, name);
  if (given === undefined) return fallback;
  const days = Number(given);
  if (!Number.isFinite(days) || days < 0) throw new Refusal(`--${name} must be a number of days, 0 or more`);
  return days;
};

/**
 * `dori cleanup [--dry-run|--apply] [--days N] [--reports-days N]`: prints the plan and touches nothing unless
 * `--apply` is given. A failed removal is reported and the rest of the sweep continues.
 */
export function runCleanup(d: Deps, a: Args): number {
  if (a.pos.length > 1) throw new Refusal("cleanup takes no arguments besides its flags");
  const apply = a.flags.has("apply");
  if (apply && a.flags.has("dry-run")) throw new Refusal("give --apply or --dry-run, not both");
  const scratchDays = daysFlag(a, "days", SCRATCH_DAYS);
  const reportsDays = daysFlag(a, "reports-days", REPORTS_DAYS);
  const now = d.now();
  const plan = planCleanup({
    roots: cleanupRoots(d.store.root),
    lanes: d.store.lanes(),
    now,
    scratchDays,
    reportsDays,
    maxReportBytes: REPORT_MAX_BYTES,
  });
  let removed = 0;
  let failed = plan.failures.length;
  let bytes = 0;
  if (apply) {
    const out = applyCleanup(plan, { stateDir: join(d.store.root, "state"), now });
    removed = out.removed.length;
    failed = out.failed.length;
    bytes = out.removed.reduce((sum, e) => sum + e.bytes, 0);
    for (const e of out.removed) console.log(`REMOVED ${e.path} ${e.reason} ${e.ageDays}d ${formatBytes(e.bytes)}`);
    for (const f of out.failed) console.log(`FAILED ${f.path}: ${f.error}`);
    if (out.manifest !== undefined) console.log(`CLEANUP manifest=${out.manifest}`);
  } else {
    for (const e of plan.entries) {
      bytes += e.bytes;
      console.log(`WOULD REMOVE ${e.path} ${e.reason} ${e.ageDays}d ${formatBytes(e.bytes)}`);
    }
    for (const f of plan.failures) console.log(`FAILED ${f.path}: ${f.error}`);
  }
  const word = apply ? "applied" : "dry_run";
  console.log(
    `CLEANUP ${word} entries=${plan.entries.length} removed=${removed} failed=${failed} bytes=${bytes} ` +
      `kept=${plan.kept} scratch_days=${scratchDays} reports_days=${reportsDays}`,
  );
  return failed === 0 ? 0 : 1;
}
