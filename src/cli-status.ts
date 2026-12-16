import type { Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import { reviewRunLines } from "./review-drain.ts";
import type { SessionRef } from "./runtime/types.ts";
import { RuntimeChoiceError } from "./runtime/select.ts";
import { laneStatusLines, type LaneStatusOptions } from "./status-scan.ts";
import { enabledPluginNames, pluginLines } from "./plugins/state.ts";
import { CORE_UNITS, formatSupervised, supervisorHealth, supervisorRecord } from "./supervisors.ts";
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

const dutyText = (ref: SessionRef | undefined): string => (ref === undefined ? "-" : refText(ref));

const dutyLoopText = (root: string): string | undefined => {
  const supervisor = supervisorHealth(root).find((h) => h.name === "supervisor");
  if (supervisor?.alive !== true) return undefined;
  const unit = supervisor.units.find((u) => u.name === "duty");
  return unit?.alive === true && unit.pid !== undefined ? `supervised(pid=${unit.pid})` : undefined;
};

export async function status(d: Deps, opts: LaneStatusOptions = {}): Promise<void> {
  const notices = await repairStaleRoles(d);
  console.log(runtimeLine(d));
  const roles = d.store.roles();
  const show = (ref: SessionRef | undefined) => (ref ? refText(ref) : "-");
  const dutyLoop = dutyLoopText(d.store.root);
  console.log(
    `lead=${show(roles.lead)} duty=${dutyText(roles.duty)}${dutyLoop === undefined ? "" : ` duty-loop=${dutyLoop}`} home=${d.store.root}`,
  );
  for (const line of notices) console.log(line);
  const health = supervisorHealth(d.store.root);
  for (const line of formatSupervised(health)) console.log(line);
  if (supervisorRecord(d.store.root, "supervisor") !== undefined)
    console.log(formatUnitPlacement(health, [...CORE_UNITS, ...enabledPluginNames(d.store.root)]));
  for (const line of pluginLines(d.store.root)) console.log(line);
  for (const line of await laneStatusLines(d, d.store.lanes(), opts)) console.log(line);
  for (const line of reviewRunLines(d)) console.log(line);
  try {
    const { orphans } = await scanWorktrees(d, { dirty: false });
    if (orphans > 0) console.log(`WORKTREES ${orphans} orphan`);
  } catch {}
}
