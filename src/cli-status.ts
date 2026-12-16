import type { Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import { reviewRunLines } from "./review-drain.ts";
import type { SessionRef } from "./runtime/types.ts";
import { RuntimeChoiceError } from "./runtime/select.ts";
import { laneStatusLines, type LaneStatusOptions } from "./status-scan.ts";
import { enabledPluginNames, pluginLines } from "./plugins/state.ts";
import { CORE_UNITS, formatSupervised, supervisorHealth } from "./supervisors.ts";
import { formatUnitPlacement } from "./unit-placement.ts";
import { repairStaleRoles } from "./role-reconcile.ts";
import { scanWorktrees } from "./worktrees.ts";

function runtimeLine(d: Deps): string {
  try {
    const c = d.choice();
    return `RUNTIME ${c.kind} (from ${c.source})`;
  } catch (e) {
    if (e instanceof RuntimeChoiceError) return `RUNTIME unset: ${e.message}`;
    throw e;
  }
}

const dutyText = (root: string, ref: SessionRef | undefined): string => {
  if (ref !== undefined) return refText(ref);
  const supervisor = supervisorHealth(root).find((h) => h.name === "supervisor");
  if (supervisor?.alive !== true) return "-";
  const unit = supervisor.units.find((u) => u.name === "duty");
  return unit?.alive === true && unit.pid !== undefined ? `supervised(pid=${unit.pid})` : "-";
};

export async function status(d: Deps, opts: LaneStatusOptions = {}): Promise<void> {
  const notices = await repairStaleRoles(d);
  console.log(runtimeLine(d));
  const roles = d.store.roles();
  const show = (ref: SessionRef | undefined) => (ref ? refText(ref) : "-");
  console.log(`lead=${show(roles.lead)} duty=${dutyText(d.store.root, roles.duty)} home=${d.store.root}`);
  for (const line of notices) console.log(line);
  const health = supervisorHealth(d.store.root);
  for (const line of formatSupervised(health)) console.log(line);
  if (health.some((h) => h.name === "supervisor"))
    console.log(formatUnitPlacement(health, [...CORE_UNITS, ...enabledPluginNames(d.store.root)]));
  for (const line of pluginLines(d.store.root)) console.log(line);
  for (const line of await laneStatusLines(d, d.store.lanes(), opts)) console.log(line);
  for (const line of reviewRunLines(d)) console.log(line);
  try {
    const { orphans } = await scanWorktrees(d, { dirty: false });
    if (orphans > 0) console.log(`WORKTREES ${orphans} orphan`);
  } catch {}
}
