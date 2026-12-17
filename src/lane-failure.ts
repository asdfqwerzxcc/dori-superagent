import type { DutyEvent } from "./duty.ts";
import type { Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { outputRegion } from "./lane-watch.ts";
import { refText } from "./refs.ts";
import { SCREEN_LINES } from "./runtime/screen.ts";
import type { Lane } from "./store-types.ts";
import { printable } from "./unit-placement.ts";

export type PaneFailure = { readonly kind: "provider_error" | "permission_error"; readonly text: string };

const TAIL_LINES = 12;
const MAX_LINE = 200;
const BARE_STATUS = /^(?:failed|error)\s*[·•]\s*(?:provider|permission)_error$/i;
const SIGNAL = /permission_error|provider_error|\bwindow has ended\b|\b403\b/i;

const classify = (line: string): PaneFailure["kind"] =>
  /permission_error/i.test(line) ? "permission_error" : "provider_error";

/** The last pane output line that names a provider failure, collapsed to `provider_error: <line>`. */
export function paneFailure(screen: string): PaneFailure | undefined {
  const lines = outputRegion(screen)
    .split("\n")
    .map((line) => printable(line).replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
  const matches = lines.slice(-TAIL_LINES).filter((line) => SIGNAL.test(line));
  const chosen = matches.findLast((line) => !BARE_STATUS.test(line)) ?? matches.at(-1);
  if (chosen === undefined) return undefined;
  const kind = classify(chosen);
  const line = chosen.length > MAX_LINE ? `${chosen.slice(0, MAX_LINE - 1)}…` : chosen;
  return { kind, text: `${kind}: ${line}` };
}

async function readPaneFailure(d: Deps, lane: Lane): Promise<PaneFailure | undefined> {
  try {
    return paneFailure(await d.runtimes.for(lane.sessionRef).read(lane.sessionRef, SCREEN_LINES));
  } catch {
    return undefined;
  }
}

/**
 * A lane recorded `waiting` whose pane's last output names a provider failure is failed, not idle-waiting: the lead is
 * told once per distinct failure with that one-line signal, the lane record keeps a `note` for dori status, and the
 * lane is not nudged or escalated. True means this pass handled the lane (failed, or it moved on during the read);
 * false leaves it on the ordinary waiting path.
 */
export async function reportWaitingFailure(d: Deps, lane: Lane, events: DutyEvent[], now: number): Promise<boolean> {
  const failure = await readPaneFailure(d, lane);
  const current = d.store.lane(lane.key);
  if (
    current === undefined ||
    current.status !== "waiting" ||
    current.migration === true ||
    current.sessionRef.id !== lane.sessionRef.id ||
    current.lastActivityAt !== lane.lastActivityAt
  )
    return true;
  if (failure === undefined) {
    if (lane.failure !== undefined) {
      delete lane.failure;
      d.store.saveLane(lane);
    }
    return false;
  }
  if (lane.failure?.text === failure.text) return true;
  lane.failure = { at: now, text: failure.text };
  lane.log.push({ at: now, kind: "note", text: failure.text });
  d.store.saveLane(lane);
  await tellLead(d, `[FAILED ${lane.key}] ${refText(lane.sessionRef)} is failed, not waiting: ${failure.text}`, "duty");
  events.push({ lane: lane.key, action: "failed", detail: failure.text });
  return true;
}
