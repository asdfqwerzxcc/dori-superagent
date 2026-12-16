import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shq } from "./delivery.ts";
import { ensureDutyForUp, notifyDutyLead } from "./duty-agent.ts";
import { prompt, type Deps } from "./harness.ts";
import { leadRestartBusy } from "./lead-restart-busy.ts";
import {
  clearLeadSession,
  pointerSessionFor,
  readLeadSession,
  recordOpenedLeadSession,
  resolveLeadSession,
  resolveResumeSession,
  writeLeadSession,
} from "./lead-session.ts";
import { LEAD_ENV, leadCheck, reviveLeadInPane } from "./lead-revive.ts";
import { leadStarting, markLeadStarting, clearLeadStarting } from "./lead-starting.ts";
import { loopArgs, readLoopCaps } from "./loop-caps.ts";
import { buildLeadCommand } from "./lead-swap-target.ts";
import { refText } from "./refs.ts";
import { adoptPointerLead } from "./lead-adopt.ts";
import { groupId } from "./runtime/group.ts";
import { openSession, type SessionRef } from "./runtime/types.ts";
import { superviseHome, type SupervisedState } from "./supervise-home.ts";
import { ensureDoriOmoConfig } from "./omo-workspace.ts";
import { enabledPluginNames } from "./plugins/state.ts";
import { CORE_UNITS, formatEnsureUp, formatSupervised, supervisorHealth } from "./supervisors.ts";
import { formatUnitPlacement } from "./unit-placement.ts";
import { unitMode } from "./supervisors/unit-mode.ts";
import { CEILING_VARS } from "./worker-limits.ts";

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
  ensureDoriOmoConfig(d.store.root, undefined, cwd);
  const previous = d.store.roles().lead ?? (await adoptPointerLead(d));
  if (leadRestartBusy(d.store.root)) {
    // The kill -> shell -> relaunch window is legitimate: a second lead here would split the conversation.
    await supervise(d, !supervisorsAlive(d.store.root));
    console.log("UP lead restart in progress; not opening a second lead");
    return;
  }
  const units = unitMode(d.store.root);
  const agent = (name: string) => `${d.agentCmd} --append-system-prompt ${shq(renderPrompt(d, name))}`;
  // A live lead owns the human conversation: opening a second workspace and duty would split it and orphan this one.
  const check = previous !== undefined ? await leadCheck(d, previous) : undefined;
  const liveness = check?.liveness;
  // r2/r5: an unreadable tree or a refused probe is unverified. The old agent may still be appending to its transcript,
  // so no second lead is opened and no transcript is shared until the pane is proven shell/gone.
  if (previous !== undefined && (liveness === "doubt" || liveness === "unverified")) {
    const state = await supervise(d, !supervisorsAlive(d.store.root));
    if (previous !== undefined && supervisorAlive(d.store.root)) {
      await ensureDutyForUp(d, previous, cwd, agent, true);
    }
    const why = liveness === "doubt" ? "its pane's process tree is unreadable" : "its pane did not answer the probe";
    console.log(`UP lead unverified (${why}); keeping ${refText(previous)} units=${units}`);
    showUnitPlacement(d, state, units);
    return;
  }
  if (!retireOld && previous !== undefined && liveness === "alive") {
    clearLeadStarting(d.store.root);
    // A dead supervisor or watchdog is what this path must start; a live one is left exactly as it is.
    const state = await supervise(d, !supervisorsAlive(d.store.root));
    if (supervisorAlive(d.store.root)) {
      await ensureDutyForUp(d, previous, cwd, agent, true);
    }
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
  if (
    !retireOld &&
    previous !== undefined &&
    liveness === "shell" &&
    (await reviveLeadInPane(d, previous, agent("lead.md"), cwd))
  ) {
    const state = await supervise(d, !supervisorsAlive(d.store.root));
    if (supervisorAlive(d.store.root)) {
      await ensureDutyForUp(d, previous, cwd, agent, true);
    } else {
      const duty = d.store.roles().duty;
      if (duty !== undefined) notifyDutyLead(d, duty, previous, cwd, false);
    }
    console.log(`UP lead revived in ${refText(previous)} (no agent in the pane); units=${units}`);
    showUnitPlacement(d, state, units);
    return;
  }
  // Doubt never reaches here: it kept the registered lead above.
  const caps = readLoopCaps(d.store.root);
  const rt = d.runtimes.default;
  const env = { DORI_HOME: d.store.root };
  // r2: a replacement lead resumes the conversation whose transcript is known (-session), never a blank one. A live
  // lead replaced with --retire-old is the one exception: two agents must not append to the same transcript.
  const sharesLiveTranscript = retireOld && liveness === "alive";
  const resume = sharesLiveTranscript ? undefined : resolveResumeSession(d.store.root, previous, cwd, { now: d.now() });
  const exclude = sharesLiveTranscript
    ? [
        readLeadSession(d.store.root)?.session,
        previous === undefined ? undefined : resolveLeadSession(d.store.root, previous, cwd, { now: d.now() }),
      ].filter((path): path is string => path !== undefined)
    : [];
  const openedAt = d.now();
  const leadCommand =
    resume === undefined
      ? agent("lead.md")
      : buildLeadCommand(d.agentCmd, resume, renderPrompt(d, "lead.md"), process.platform);
  markLeadStarting(d.store.root);
  // herdr ignores the group of a workspace-root session and reports the new workspace as the lead ref's group.
  let lead: SessionRef;
  try {
    lead = await openSession(
      rt,
      { name: "dori", role: "lead", container: "workspace-root", cwd, env: LEAD_ENV, group: groupId(d.store.root) },
      leadCommand,
    );
    d.store.setRole("lead", lead);
  } catch (e) {
    clearLeadStarting(d.store.root);
    throw e;
  }
  if (resume === undefined) {
    const recorded = await recordOpenedLeadSession(d.store.root, lead, cwd, openedAt, {
      now: d.now(),
      ...(d.sleep === undefined ? {} : { sleep: d.sleep }),
      ...(exclude.length === 0 ? {} : { exclude }),
    });
    if (recorded === undefined && sharesLiveTranscript) clearLeadSession(d.store.root);
  } else {
    writeLeadSession(d.store.root, lead, resume, d.now());
  }
  const dutyLeadSession = sharesLiveTranscript ? (pointerSessionFor(d.store.root, lead) ?? null) : undefined;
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
    const duty = await ensureDutyForUp(d, lead, cwd, agent, true, true, dutyLeadSession);
    console.log(`UP loops are supervised; duty=${refText(duty.ref)} (duty-loop=supervised(${dutyUnit}))`);
    // The supervisor runs the loops; a dead watchdog beside it is still this path's to start.
    const state = await supervise(d, !supervisorsAlive(d.store.root));
    console.log(
      `UP runtime=${rt.kind} lead=${refText(lead)} duty=${refText(duty.ref)} duty-loop=supervised(${dutyUnit}) loops=supervised ensure-up=${ensureLine(state)} units=${units}`,
    );
    for (const line of formatSupervised(state.health)) console.log(line);
    showUnitPlacement(d, state, units);
    console.log(formatEnsureUp(state.ensureUp, state.off));
    await retire();
    return;
  }
  const duty = await ensureDutyForUp(d, lead, cwd, agent, false, false, dutyLeadSession);
  const loop = await openSession(
    rt,
    { name: "duty-loop", role: "duty-loop", container: "split-below", near: duty.ref, cwd, env, ...inGroup },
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
    `UP runtime=${rt.kind} lead=${refText(lead)} duty=${refText(duty.ref)} loop=${refText(loop)} hourly=${refText(hourly)} home=${d.store.root} units=${units}`,
  );
  console.log(formatEnsureUp(state.ensureUp, state.off));
  await retire();
}

export { status } from "./cli-status.ts";
