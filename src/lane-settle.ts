import type { Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { nextWatch, observe, watched, WORKING_STALE_MS } from "./lane-watch.ts";
import type { Lane } from "./store-types.ts";

/**
 * The pane's word is a hint: a lane record can keep saying `working` long after its pane went quiet. Output and files
 * are the evidence, and a working lane whose evidence stopped moving for WORKING_STALE_MS is demoted to `waiting`.
 * Returns true when it was demoted. With no readable signal, a pane that says working counts as activity (as before)
 * and an idle one is left alone, so its idle minutes still accumulate for the nudges. A pane whose screen could not be
 * read is doubt, not stillness: a still file stamp alone never demotes it, because the lane may be printing into a pane
 * the hub cannot read. `demotedAt` keeps the lane on the nudge/escalation path: only an agent that reported `waiting`
 * itself is left alone. A lane with neither a readable pane nor a file stamp is blind; one that stays blind for a whole
 * stale window is a ghost a person has to look at, so the lead hears about it once.
 */
export async function settleWorking(d: Deps, lane: Lane, paneWorking: boolean, now: number): Promise<boolean> {
  const seen = await observe(d, lane);
  // The read is async: a report, a READY or a migration may have landed meanwhile, and must not be overwritten.
  const current = d.store.lane(lane.key);
  if (
    current === undefined ||
    current.status !== "working" ||
    !watched(current) ||
    current.sessionRef.id !== lane.sessionRef.id ||
    current.lastActivityAt !== lane.lastActivityAt ||
    current.watch?.at !== lane.watch?.at
  )
    return false;
  const next = nextWatch(current, seen, now);
  if (next === undefined) {
    // Nothing readable at all: no pane and no file stamp. Doubt is not stillness, but doubt forever cannot mask a ghost.
    if (current.blindSince === undefined) {
      current.blindSince = now;
      d.store.saveLane(current);
    } else if (current.blindAlerted !== true && now - current.blindSince >= WORKING_STALE_MS) {
      const minutes = Math.floor((now - current.blindSince) / 60_000);
      current.blindAlerted = true;
      current.log.push({ at: now, kind: "stuck", text: `no readable pane or file evidence for ${minutes} min` });
      d.store.saveLane(current);
      await tellLead(
        d,
        `[BLIND ${current.key}] no readable pane and no file evidence for ${minutes} min: the lane may be a ghost. ` +
          `Check it, or drop it: dori done --drop ${current.key} --reason <text>`,
        "duty",
      );
    }
    if (!paneWorking) return false;
    current.lastActivityAt = now;
    d.store.saveLane(current);
    return false;
  }
  // Evidence is back: the blind clock starts over.
  if (current.blindSince !== undefined) {
    delete current.blindSince;
    delete current.blindAlerted;
    d.store.saveLane(current);
  }
  if (next.moved || current.watch === undefined) {
    current.watch = next.watch;
    if (next.moved) current.lastActivityAt = now;
    d.store.saveLane(current);
    return false;
  }
  // No move, and no readable pane behind the file stamp: the pass has no evidence of stillness, so it stays a hint.
  if (seen.paneUnreadable === true) return false;
  if (now - Math.max(next.watch.at, current.lastActivityAt) < WORKING_STALE_MS) return false;
  current.status = "waiting";
  current.demotedAt = now;
  delete current.watch;
  current.log.push({
    at: now,
    kind: "demoted",
    text: `no pane output or file change for ${WORKING_STALE_MS / 60_000} min`,
  });
  d.store.saveLane(current);
  return true;
}
