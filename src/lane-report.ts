// `dori report` and `dori ready`: a lane's word to the lead, recorded on its lane record first.

import { runHook } from "./hooks.ts";
import { settled, tellLead, type SendResult } from "./inbox.ts";
import { unreadRefusal } from "./lane-ready-unread.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import type { Lane } from "./store-types.ts";

function openLane(d: Deps, key: string): Lane {
  const lane = d.store.lane(key);
  if (!lane) throw new Refusal(`no lane ${key}`);
  if (lane.status === "done" || lane.status === "lost" || lane.status === "dropped")
    throw new Refusal(`lane ${key} is ${lane.status}`);
  return lane;
}

export async function report(
  d: Deps,
  key: string,
  text: string,
  status?: "working" | "waiting",
): Promise<SendResult | undefined> {
  const lane = openLane(d, key);
  const now = d.now();
  lane.log.push({ at: now, kind: "report", text });
  lane.lastActivityAt = now;
  lane.nudges = 0;
  // A recorded READY is the lane's final word: a report that arrives afterwards is an addendum and never lowers the
  // status, so a message queued before the READY was sent cannot block `dori done`.
  const reopened = lane.status !== "ready";
  if (reopened) {
    if (status) lane.status = status;
    else if (lane.demotedAt !== undefined) lane.status = "working";
  }
  delete lane.demotedAt;
  delete lane.failure;
  d.store.saveLane(lane);
  void runHook(d, "onReport", { key, text, evidence: "" });
  return settled(tellLead(d, `[REPORT ${key}${reopened && status === "waiting" ? " WAITING" : ""}] ${text}`, key));
}

export async function ready(
  d: Deps,
  key: string,
  text: string,
  evidence: readonly string[],
): Promise<SendResult | undefined> {
  if (evidence.length === 0) throw new Refusal("READY needs at least one --evidence link (a PR, a receipt, a file)");
  // --evidence "$PR_URL" with PR_URL unset would mark the lane ready on an empty link.
  if (evidence.some((e) => !e.trim())) throw new Refusal("READY --evidence is empty: give a PR, a receipt or a file");
  if (!text.trim()) throw new Refusal("READY needs the final answer text");
  const lane = openLane(d, key);
  const unread = unreadRefusal(d, key);
  if (unread) throw new Refusal(unread);
  const now = d.now();
  // A report recorded while the lane is already READY is an update, not a refusal: a remote lane that fixed its answer
  // after the gate blocked rewrites its file. The status stays ready, the final answer is replaced, and the log and
  // the lead line say why and when.
  const update = lane.status === "ready";
  lane.status = "ready";
  lane.final = { text, evidence: [...evidence], at: now };
  lane.lastActivityAt = now;
  delete lane.failure;
  lane.log.push({ at: now, kind: "ready", text: update ? `(update) ${text}` : text });
  d.store.saveLane(lane);
  const sent = await settled(
    tellLead(d, `[READY ${key}]${update ? " (update)" : ""} ${text}\nevidence: ${evidence.join(" ")}`, key),
  );
  void runHook(d, "onReady", { key, text, evidence: evidence.join(" ") });
  d.usage.record({
    name: "dori.lane_ready",
    evidence_count: Math.min(evidence.length, 100),
    lane_minutes: Math.min(Math.floor((now - lane.createdAt) / 60_000), 10_080),
  });
  return sent;
}
