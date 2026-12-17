import type { DutyEvent } from "./duty.ts";
import type { Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { outputRegion } from "./lane-watch.ts";
import { refText } from "./refs.ts";
import { SCREEN_LINES } from "./runtime/screen.ts";
import type { Lane } from "./store-types.ts";
import { printable } from "./unit-placement.ts";

export type LaneFailureKind = "provider_error" | "permission_error";
export type PaneFailure = { readonly kind: LaneFailureKind; readonly text: string };

const TAIL_LINES = 12;
const MAX_LINE = 200;
const FOOTER = /^(?:failed|error)\s*[·•]\s*(provider|permission)_error$/i;
const PROVIDER_SIGNAL = /provider_error|\bwindow has ended\b/i;
const PERMISSION_SIGNAL = /permission_error/i;
const HTTP_403 = [
  /\bHTTP(?:\/[\d.]+)?\s+403\b/i,
  /\b403\s+(?:Forbidden|Unauthorized|Too Many Requests)\b/i,
  /\b(?:error|status|status_code|code|response)\b[^0-9\n]{0,4}403\b/i,
  /^403\s*[:·-]/,
];

const isSignal = (line: string): boolean =>
  PROVIDER_SIGNAL.test(line) || PERMISSION_SIGNAL.test(line) || HTTP_403.some((pattern) => pattern.test(line));

const classify = (line: string): LaneFailureKind =>
  PERMISSION_SIGNAL.test(line) ? "permission_error" : "provider_error";

const footerKind = (footer: string): LaneFailureKind =>
  (FOOTER.exec(footer)?.[1] ?? "").toLowerCase() === "permission" ? "permission_error" : "provider_error";

const clip = (line: string): string => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line);

/**
 * The latest pane output line that names a provider failure, collapsed to `<kind>: <line>`. A bare
 * `failed · <kind>_error` footer decides the kind; a message line of the same kind above it is kept as the text.
 * A bare 403 needs HTTP/error context so line numbers and test counts never read as a provider failure.
 */
export function paneFailure(screen: string): PaneFailure | undefined {
  const lines = outputRegion(screen)
    .split("\n")
    .map((line) => printable(line).replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
  const tail = lines.slice(-TAIL_LINES);
  const footer = tail.findLast((line) => FOOTER.test(line));
  const matches = tail.filter((line) => line !== footer && isSignal(line));
  if (footer !== undefined) {
    const kind = footerKind(footer);
    const chosen = matches.findLast((line) => classify(line) === kind) ?? footer;
    return { kind, text: `${kind}: ${clip(chosen)}` };
  }
  const chosen = matches.at(-1);
  if (chosen === undefined) return undefined;
  const kind = classify(chosen);
  return { kind, text: `${kind}: ${clip(chosen)}` };
}

type PaneRead =
  | { readonly state: "failure"; readonly failure: PaneFailure }
  | { readonly state: "none" }
  | { readonly state: "unreadable" };

async function readPaneFailure(d: Deps, lane: Lane): Promise<PaneRead> {
  try {
    const screen = await d.runtimes.for(lane.sessionRef).read(lane.sessionRef, SCREEN_LINES);
    if (typeof screen !== "string") return { state: "unreadable" };
    const failure = paneFailure(screen);
    return failure === undefined ? { state: "none" } : { state: "failure", failure };
  } catch {
    return { state: "unreadable" };
  }
}

/**
 * A lane recorded `waiting` whose pane's last output names a provider failure is failed, not idle-waiting: the lead is
 * told once per distinct failure with that one-line signal, the lane record keeps a `note` for dori status, and the
 * lane is not nudged or escalated. The record is re-read after the pane read and saved only when the whole snapshot is
 * unchanged, so a concurrent update is never overwritten. An unreadable pane keeps an already recorded failure and
 * still skips the lane; true means this pass handled the lane, false leaves it on the ordinary waiting path.
 */
export async function reportWaitingFailure(d: Deps, lane: Lane, events: DutyEvent[], now: number): Promise<boolean> {
  const read = await readPaneFailure(d, lane);
  const current = d.store.lane(lane.key);
  if (current === undefined || current.status !== "waiting" || JSON.stringify(current) !== JSON.stringify(lane))
    return true;
  if (read.state === "unreadable") return current.failure !== undefined;
  if (read.state === "none") {
    if (current.failure !== undefined) {
      delete current.failure;
      delete lane.failure;
      d.store.saveLane(current);
    }
    return false;
  }
  if (current.failure?.text === read.failure.text) return true;
  current.failure = { at: now, text: read.failure.text };
  current.log.push({ at: now, kind: "note", text: read.failure.text });
  d.store.saveLane(current);
  await tellLead(
    d,
    `[FAILED ${current.key}] ${refText(current.sessionRef)} is failed, not waiting: ${read.failure.text}`,
    "duty",
  );
  events.push({ lane: current.key, action: "failed", detail: read.failure.text });
  return true;
}
