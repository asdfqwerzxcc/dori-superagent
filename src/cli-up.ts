import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shq } from "./delivery.ts";
import { prompt, type Deps } from "./harness.ts";
import { leadRestartBusy } from "./lead-restart-busy.ts";
import { LEAD_ENV, leadCheck, reviveLeadInPane } from "./lead-revive.ts";
import { leadStarting, markLeadStarting, clearLeadStarting } from "./lead-starting.ts";
import { loopArgs, readLoopCaps } from "./loop-caps.ts";
import { refText } from "./refs.ts";
import { reviewRunLines } from "./review-drain.ts";
import { groupId } from "./runtime/group.ts";
import { openSession, type SessionRef } from "./runtime/types.ts";
import { RuntimeChoiceError } from "./runtime/select.ts";
import { laneStatusLines, type LaneStatusOptions } from "./status-scan.ts";
import { superviseHome, type SupervisedState } from "./supervise-home.ts";
import { pluginLines, enabledPluginNames } from "./plugins/state.ts";
import { CORE_UNITS, formatEnsureUp, formatSupervised, supervisorHealth } from "./supervisors.ts";
import { formatUnitPlacement } from "./unit-placement.ts";
import { unitMode } from "./supervisors/unit-mode.ts";
import { CEILING_VARS } from "./worker-limits.ts";
import { scanWorktrees } from "./worktrees.ts";

/** True when the supervisor itself is up; its units, and the loops, are then supervised. */
const supervisorAlive = (root: string): boolean =>
  supervisorHealth(root).some((h) => h.name === "supervisor" && h.alive);

/**
 * True when every recorded supervisor is up, the watchdog included. `ensureSupervisors` skips a live record and waits
 * only for what it spawned, so asking it under a healthy pair stays instant; a missing or dead watchdog would otherwise
 * stay DOWN until `dori restart`.
 */
const supervisorsAlive = (root: string): boolean => supervisorHealth(root).every((h) => h.alive);

/** A supervisor younger than this may still be registering its units, so its UNITS line is a startup snapshot. */
const STARTUP_WINDOW_MS = 30_000;

/**
 * The lead is the pane that answers the human, so it must never hold its turn on a foreground child: the engine
 * promotes one only at its prompt-cache budget (270 s at a 5m TTL) and prints nothing meanwhile, which is why an
 * inbound message queued behind a 5m task call for 5m. On engines that know the marker an omitted
 * `run_in_background` defaults to true while an explicit false still blocks; engines that predate it ignore the
 * variable. Duty and the loops keep the engine default, so only the pane that talks to the human is affected.
 */
const supervise = (d: Deps, startMissing: boolean): Promise<SupervisedState> =>
  d.supervise !== undefined
    ? d.supervise(d.store.root, { startMissing, log: (line) => console.log(line) })
    : superviseHome(d.store.root, { startMissing, log: (line) => console.log(line) });

function renderPrompt(d: Deps, name: string): string {
  const dir = join(d.store.root, "prompts");
  mkdirSync(dir, { recursive: true });
  const src = prompt(name, { dori: d.doriCmd, ...CEILING_VARS });
  const out = join(dir, name);
  writeFileSync(out, src);
  return out;
}

/**
 * The `UNITS panes=…` line for a live supervisor in pane mode. A young record (started within 30 s) is labelled
 * `snapshot=startup`, so a starting unit is never shown as lost; a dead record or a headless home prints nothing.
 */
const showUnitPlacement = (d: Deps, state: SupervisedState, mode: "panes" | "headless"): void => {
  if (mode !== "panes") return;
  const supervisor = state.health.find((h) => h.name === "supervisor");
  if (supervisor?.alive !== true || supervisor.pid === undefined) return;
  const expected = [...CORE_UNITS, ...enabledPluginNames(d.store.root)];
  const young = supervisor.startedAt !== undefined && Date.now() - supervisor.startedAt < STARTUP_WINDOW_MS;
  console.log(formatUnitPlacement(state.health, expected, young));
};

const ensureLine = (state: SupervisedState): string =>
  state.off ? "off" : state.ensureUp.alive ? `pid=${state.ensureUp.pid ?? "?"}` : "DOWN";

/**
 * Opens lead, duty, the duty loop and the hourly loop on the selected runtime and registers all four roles. herdr: the
 * lead is a new workspace's root pane, duty a tab in it, the loops splits below duty. hc: four terminals labelled with
 * this home's group. When the loops are supervised, their panes are not opened and the stale loop roles are dropped.
 */
export async function up(d: Deps, cwd: string, retireOld = false): Promise<void> {
  const previous = d.store.roles().lead;
  if (leadRestartBusy(d.store.root)) {
    // The kill -> shell -> relaunch window is legitimate: a second lead here would split the conversation.
    await supervise(d, !supervisorsAlive(d.store.root));
    console.log("UP lead restart in progress; not opening a second lead");
    return;
  }
  const units = unitMode(d.store.root);
  const agent = (name: string) => `${d.agentCmd} --append-system-prompt ${shq(renderPrompt(d, name))}`;
  // A live lead owns the human conversation: opening a second workspace and duty would split it and orphan this one.
  const check = !retireOld && previous !== undefined ? await leadCheck(d, previous) : undefined;
  const liveness = check?.liveness;
  if (previous !== undefined && (liveness === "alive" || liveness === "unverified")) {
    if (liveness === "alive") clearLeadStarting(d.store.root);
    // A dead supervisor or watchdog is what this path must start; a live one is left exactly as it is.
    const state = await supervise(d, !supervisorsAlive(d.store.root));
    console.log(`UP lead ${liveness}; ensuring units only (lead=${refText(previous)}) units=${units}`);
    showUnitPlacement(d, state, units);
    return;
  }
  const start = leadStarting(d.store.root);
  if (!retireOld && start.starting) {
    await supervise(d, !supervisorsAlive(d.store.root));
    console.log(`UP lead starting (attempts=${start.attempts}); not opening another lead`);
    return;
  }
  // D2: a pane whose TUI exited still exists, and herdr may keep calling it `working`. It is typed into only at a proven
  // empty prompt, once ever, with the snapshot confirmed 300 ms later; anything unproven is replaced below.
  if (previous !== undefined && liveness === "shell" && (await reviveLeadInPane(d, previous, agent("lead.md"), cwd))) {
    const state = await supervise(d, !supervisorsAlive(d.store.root));
    console.log(`UP lead revived in ${refText(previous)} (no agent in the pane); units=${units}`);
    showUnitPlacement(d, state, units);
    return;
  }
  // Doubt (an unreadable snapshot) is never typed into either, and never reported as a live lead: the incident's own
  // steady state was exactly that doubt, so it opens a new lead like a proven dead one.
  if (liveness === "doubt") console.log("UP lead unproven (its pane's process tree is unreadable); opening a new lead");
  const caps = readLoopCaps(d.store.root);
  const rt = d.runtimes.default;
  const env = { DORI_HOME: d.store.root };
  markLeadStarting(d.store.root);
  // herdr ignores the group of a workspace-root session and reports the new workspace as the lead ref's group.
  let lead: SessionRef;
  try {
    lead = await openSession(
      rt,
      { name: "dori", role: "lead", container: "workspace-root", cwd, env: LEAD_ENV, group: groupId(d.store.root) },
      agent("lead.md"),
    );
    d.store.setRole("lead", lead);
  } catch (e) {
    clearLeadStarting(d.store.root);
    throw e;
  }
  const group = lead.group;
  const inGroup = group === undefined ? {} : { group };
  const retire = async () => {
    if (!retireOld || previous === undefined || previous.id === lead.id) return;
    try {
      await rt.close(previous, "container");
      console.log(`UP retired previous lead ${refText(previous)}`);
    } catch (e) {
      console.log(`UP could not retire ${refText(previous)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  // A live supervisor runs duty as its own unit: opening the duty session here would be the second duty the lock exists
  // to prevent. This path opens the lead only and reports which process owns duty instead.
  if (supervisorAlive(d.store.root)) {
    d.store.clearRole("duty-loop");
    d.store.clearRole("hourly-loop");
    const supervisor = supervisorHealth(d.store.root).find((h) => h.name === "supervisor");
    const unit = supervisor?.units.find((u) => u.name === "duty");
    const dutyUnit = unit === undefined ? "restarting" : `pid=${unit.pid}${unit.alive ? "" : "(dead)"}`;
    console.log(`UP loops are supervised; not opening a second duty (duty=${dutyUnit})`);
    // The supervisor runs the loops; a dead watchdog beside it is still this path's to start.
    const state = await supervise(d, !supervisorsAlive(d.store.root));
    console.log(
      `UP runtime=${rt.kind} lead=${refText(lead)} duty=supervised(${dutyUnit}) loops=supervised ensure-up=${ensureLine(state)} units=${units}`,
    );
    for (const line of formatSupervised(state.health)) console.log(line);
    showUnitPlacement(d, state, units);
    console.log(formatEnsureUp(state.ensureUp, state.off));
    await retire();
    return;
  }
  const duty = await openSession(
    rt,
    { name: "duty", role: "duty", container: "tab", cwd, env, ...inGroup },
    agent("duty.md"),
  );
  d.store.setRole("duty", duty);
  const loop = await openSession(
    rt,
    { name: "duty-loop", role: "duty-loop", container: "split-below", near: duty, cwd, env, ...inGroup },
    `${d.doriCmd} duty --interval 60`,
  );
  d.store.setRole("duty-loop", loop);
  const hourlyEnv = rt.kind === "herdr" && group !== undefined ? { ...env, HERDR_WORKSPACE_ID: group } : env;
  const loopCommand = [d.doriCmd, ...loopArgs(caps, ["loop"])].join(" ");
  const hourly = await openSession(
    rt,
    { name: "hourly-loop", role: "hourly-loop", container: "split-below", near: loop, cwd, env: hourlyEnv, ...inGroup },
    loopCommand,
  );
  d.store.setRole("hourly-loop", hourly);
  // Pane mode: the loops are this command's children, so a supervisor must not be started beside them.
  const state = await supervise(d, false);
  console.log(
    `UP runtime=${rt.kind} lead=${refText(lead)} duty=${refText(duty)} loop=${refText(loop)} hourly=${refText(hourly)} home=${d.store.root} units=${units}`,
  );
  console.log(formatEnsureUp(state.ensureUp, state.off));
  await retire();
}

/** The runtime line first (a runtime that cannot be chosen is shown, not thrown; a bad setting still throws). */
function runtimeLine(d: Deps): string {
  try {
    const c = d.choice();
    return `RUNTIME ${c.kind} (from ${c.source})`;
  } catch (e) {
    if (e instanceof RuntimeChoiceError) return `RUNTIME unset: ${e.message}`;
    throw e;
  }
}

/**
 * The `duty` column. roles.json holds fan refs only, so a home whose duty runs as a supervisor unit records no duty
 * role; printing `-` then reads as "duty is down" beside a SUPERVISED line that shows it up. The unit's live pid is
 * printed in the same wording `dori up` uses; no supervisor, a dead unit or a missing unit record keeps `-`.
 */
const dutyText = (root: string, ref: SessionRef | undefined): string => {
  if (ref !== undefined) return refText(ref);
  const supervisor = supervisorHealth(root).find((h) => h.name === "supervisor");
  if (supervisor?.alive !== true) return "-";
  const unit = supervisor.units.find((u) => u.name === "duty");
  return unit?.alive === true && unit.pid !== undefined ? `supervised(pid=${unit.pid})` : "-";
};

/**
 * Runtime, roles with their liveness, the supervised processes and their heartbeats, then the lanes. A role whose pane
 * is gone is printed as STALE, never silently accepted by the next send.
 */
export async function status(d: Deps, opts: LaneStatusOptions = {}): Promise<void> {
  console.log(runtimeLine(d));
  const roles = d.store.roles();
  const show = (ref: SessionRef | undefined) => (ref ? refText(ref) : "-");
  console.log(`lead=${show(roles.lead)} duty=${dutyText(d.store.root, roles.duty)} home=${d.store.root}`);
  for (const [role, ref] of Object.entries(roles)) {
    if (ref === undefined) continue;
    try {
      const { status: st } = await d.runtimes.for(ref).probe(ref);
      if (st === "gone") console.log(`STALE ${role}=${refText(ref)}: pane not found`);
    } catch {
      console.log(`UNVERIFIED ${role}=${refText(ref)}: its runtime did not answer`);
    }
  }
  for (const line of formatSupervised(supervisorHealth(d.store.root))) console.log(line);
  for (const line of pluginLines(d.store.root)) console.log(line);
  for (const line of await laneStatusLines(d, d.store.lanes(), opts)) console.log(line);
  for (const line of reviewRunLines(d)) console.log(line);
  try {
    const { orphans } = await scanWorktrees(d, { dirty: false });
    if (orphans > 0) console.log(`WORKTREES ${orphans} orphan`);
  } catch {
    // The lane table has already printed; a broken worktree root must not hide it.
  }
}
