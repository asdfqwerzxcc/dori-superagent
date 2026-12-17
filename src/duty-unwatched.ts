// Duty's passes over lanes the watching loop leaves alone: a LOST record only a person can close, and READY work whose
// pane closed after the final answer. Neither pass changes a lane's status; each writes at most one log entry and
// tells the lead.

import { failureDetail } from "./delivery.ts";
import type { DutyEvent } from "./duty.ts";
import type { Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { type ProcessSource, checkWedge } from "./lane-wedge.ts";
import { lostAt } from "./lane-watch.ts";
import { refText } from "./refs.ts";
import type { Lane } from "./store-types.ts";

/** A LOST lane is a record nobody closes on its own: the lead hears about it again at most once a day. */
const LOST_REMIND_MS = 24 * 3_600_000;
const HOUR_MS = 3_600_000;

/** Tells the lead each LOST lane is still there, at most once every LOST_REMIND_MS. */
export async function remindLostLanes(d: Deps, events: DutyEvent[]): Promise<void> {
  for (const listed of d.store.lanes()) {
    if (listed.status !== "lost") continue;
    try {
      if (await remindLost(d, listed)) events.push({ lane: listed.key, action: "lost-reminder" });
    } catch (e) {
      events.push({ lane: listed.key, action: "lane-failed", detail: failureDetail(e) });
    }
  }
}

/**
 * The first [LOST] went out when the pane was lost; this keeps the record from going quiet. It changes no status: only
 * a person drops a lane. Returns whether a reminder was sent.
 */
async function remindLost(d: Deps, listed: Lane): Promise<boolean> {
  const lane = d.store.lane(listed.key);
  if (lane === undefined || lane.status !== "lost") return false;
  const now = d.now();
  const lastNotice = lane.log.reduce(
    (at, e) => (e.kind === "lost" || e.kind === "lost-reminder" ? Math.max(at, e.at) : at),
    0,
  );
  if (now - lastNotice < LOST_REMIND_MS) return false;
  const ageH = Math.floor((now - lostAt(lane)) / HOUR_MS);
  lane.log.push({
    at: now,
    kind: "lost-reminder",
    text: `still lost ${ageH}h after the pane closed; lead re-notified`,
  });
  d.store.saveLane(lane);
  await tellLead(
    d,
    `[LOST ${lane.key}] still lost ${ageH}h after its pane closed; worktree and branch are kept - ` +
      `drop it: dori done --drop ${lane.key} --reason <text>`,
    "duty",
  );
  return true;
}

/** Reports each READY lane whose pane is gone once, leaving the lane ready so the landing it recorded still counts. */
export async function checkReadyPanes(d: Deps, events: DutyEvent[], procs: ProcessSource): Promise<void> {
  for (const listed of d.store.lanes()) {
    if (listed.status !== "ready" || listed.migration === true) continue;
    try {
      const lane = d.store.lane(listed.key);
      if (lane === undefined || lane.status !== "ready" || lane.migration === true) continue;
      if (lane.log.some((e) => e.kind === "lost-after-ready")) continue;
      const probe = await d.runtimes.for(lane.sessionRef).probe(lane.sessionRef);
      if (probe.status === "working") {
        const wedge = await checkWedge(d, lane, probe, d.now(), procs);
        if (wedge.event) events.push(wedge.event);
        continue;
      }
      if (probe.status !== "gone") continue;
      const reread = d.store.lane(lane.key);
      if (reread === undefined || reread.status !== "ready" || reread.sessionRef.id !== lane.sessionRef.id) continue;
      reread.log.push({ at: d.now(), kind: "lost-after-ready", text: "pane disappeared after READY; lane left ready" });
      d.store.saveLane(reread);
      await tellLead(
        d,
        `[LOST-AFTER-READY ${reread.key}] pane ${refText(reread.sessionRef)} closed after READY; the lane is still ` +
          `ready - land it with dori done ${reread.key} or drop it: dori done --drop ${reread.key} --reason <text>`,
        "duty",
      );
      events.push({ lane: reread.key, action: "lost-after-ready" });
    } catch (e) {
      // A probe that fails is doubt, not evidence: the next pass tries again.
      events.push({ lane: listed.key, action: "lane-failed", detail: failureDetail(e) });
    }
  }
}
