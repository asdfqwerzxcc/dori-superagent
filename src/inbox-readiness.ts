import { failureDetail } from "./delivery.ts";
import type { Deps } from "./harness.ts";
import { refText, sameSession } from "./refs.ts";
import { omoComposerReady, omoComposerShown, omoInputReady, omoReviewChild, SCREEN_LINES } from "./runtime/screen.ts";
import type { AgentStatus, SessionRef } from "./runtime/types.ts";

export type InboxReadiness = {
  readonly status: AgentStatus;
  /** Readiness came from the screen while the runtime still says working: hc must gate its send on that word. */
  readonly fromBusy: boolean;
  /** The screen the runtime word let through shows no composer: hold, a word alone never proves a place to type. */
  readonly hold?: boolean;
};

/** Statuses whose word is taken as ready, beyond the screen check a working pane gets (#62). */
const DELIVERABLE: ReadonlySet<AgentStatus> = new Set(["idle", "done"]);

/**
 * The inbox's readiness gate. A runtime word that lags the screen is replaced by what the screen shows: the lead's
 * composer takes a follow-up during any turn or child (r-extra1), and a lane's composer takes one only while it waits
 * (r-extra2 keeps lanes holding mid-turn). herdr's word is a detection, so an idle or done one is checked too: the
 * screen must show a composer box or the body waits (an idle word over a composer-less screen is how a swallowed body
 * got retyped every duty pass). A failed read or an empty-inbox log is doubt: the messages stay queued.
 */
export async function inboxReadiness(
  d: Deps,
  ref: SessionRef,
  status: AgentStatus,
  waiting: number,
): Promise<InboxReadiness> {
  const busy = status === "working";
  const rt = d.runtimes.for(ref);
  // Only herdr's word is a detection that can lag the TUI; hc's word is the agent's own report (docs/runtime.md), and a
  // runtime with its own transcript needs no screen. An unconfirmed body is bounded on every path (one retype, then
  // held), so an hc screen that cannot prove a delivery ends there instead of looping.
  if (!busy && (!DELIVERABLE.has(status) || rt.kind !== "herdr" || rt.transcript !== undefined))
    return { status, fromBusy: false };
  const lead = d.store.roles().lead;
  const isLead = lead !== undefined && sameSession(lead, ref);
  let screen: string;
  try {
    screen = await rt.read(ref, SCREEN_LINES);
  } catch (e) {
    hold(ref, waiting, status, `screen read failed (${failureDetail(e)})`);
    return { status, fromBusy: false, ...(busy ? {} : { hold: true }) };
  }
  if (!busy) {
    if (omoComposerShown(screen)) return { status, fromBusy: false };
    hold(ref, waiting, status, "no composer box on screen");
    return { status, fromBusy: false, hold: true };
  }
  if (isLead) {
    // The human's only interface: omo queues text typed into the composer during a turn as a follow-up prompt, so a
    // busy lead still takes the message. A dialog or a draft is the one thing that holds it.
    const composer = omoComposerReady(screen);
    if (!composer.ready) {
      hold(ref, waiting, status, composer.why);
      return { status, fromBusy: false };
    }
    if (waiting > 0)
      process.stderr.write(`dori: inbox ${refText(ref)} delivering: working, injecting into the lead's input buffer\n`);
    if (omoReviewChild(screen))
      process.stderr.write(
        `dori: inbox ${refText(ref)} warning: a gate-review child is running in the lead pane; ` +
          "reviews belong to dori review in its own session, not a lead child\n",
      );
    return { status: "idle", fromBusy: true };
  }
  const ready = omoInputReady(screen);
  if (!ready.ready) {
    hold(ref, waiting, status, ready.why);
    return { status, fromBusy: false };
  }
  if (waiting > 0) process.stderr.write(`dori: inbox ${refText(ref)} delivering: working, ${ready.why}\n`);
  return { status: "idle", fromBusy: true };
}

function hold(ref: SessionRef, waiting: number, status: AgentStatus, why: string): void {
  if (waiting > 0) process.stderr.write(`dori: inbox ${refText(ref)} queued: ${status}, ${why}\n`);
}
