// The queued → sending side of the inbox flow: one flush, from the queue through the gate and the runtime, carrying out
// what inbox-flow.ts decided. The held states live in inbox-flow-held.ts.
import { DeliveryUncertain } from "./delivery.ts";
import { afterDelivery, afterSubmit, attemptTries, move, type FlushOutcome, type InboxFlow } from "./inbox-flow.ts";
import { holdTyped, recordUncertain, retried, unconfirmed } from "./inbox-flow-held.ts";
import { Refusal } from "./refusal.ts";
import { refText } from "./refs.ts";
import type { SessionRef, SubmitResult } from "./runtime/types.ts";
import type { QueuedMessage } from "./store-types.ts";

/**
 * Delivers a session's queued messages as one batch. `held`: only messages held after an ambiguous delivery are left;
 * they wait for a person or the lead (#89). `queued` also when another flush of this session holds its inbox lock: one
 * flush per session at a time, across processes (#108). Throws DeliveryUncertain, having recorded the attempt, when the
 * batch may already have reached the session, and Refusal when the session is gone. A forwarded inbox is flushed at its
 * new ref, old entries merged in first.
 */
export async function flush(flow: InboxFlow, from: SessionRef): Promise<FlushOutcome> {
  const ref = flow.files.forwardOf(from) ?? from;
  if (flow.files.migrating(from) || flow.files.migrating(ref)) return "queued";
  if (flow.files.queued(ref).length === 0 && !flow.files.forwardPending(ref)) return "delivered";
  const release = flow.lock.take(ref, flow.now());
  if (!release) return "queued";
  try {
    flow.files.mergeForwarded(ref);
    return await drain(flow, ref);
  } finally {
    release();
  }
}

async function drain(flow: InboxFlow, ref: SessionRef): Promise<FlushOutcome> {
  // Re-read under the lock: the flush that held it may have delivered these meanwhile.
  const all = flow.files.queued(ref);
  if (all.length === 0) return "delivered";
  // A held batch's notice is durable: a flush that held it but died before the lead was told owes it here, once.
  await flow.notice.owed(
    ref,
    all.filter((m) => m.attempt?.state === "ambiguous"),
  );
  const queued = all.filter((m) => m.attempt?.state !== "ambiguous");
  const typed = queued.filter((m) => m.attempt?.state === "typed");
  // The probe carries the #62 screen check: an omo with live monitors between turns reads idle, so the screen is the
  // gate and a stale `working` lane record never holds a message this pane can read.
  const gate = await flow.evidence.gate(ref, queued.length);
  switch (move(gate, typed.length, queued.length)) {
    case "refuse":
      throw new Refusal(`pane ${refText(ref)} is gone; ${all.length} message(s) kept in its inbox`);
    case "held":
      return "held";
    case "agent-left":
      // The agent is gone from the session: an Enter later would go to another agent's empty input.
      if (typed.length > 0) await holdTyped(flow, ref, typed, "the agent left the pane before its Enter");
      return "no-agent";
    case "wait":
      return "queued";
    case "enter":
      return await enter(flow, ref, typed, queued);
    case "send":
      return await sendBody(flow, ref, queued, gate.fromBusy);
  }
}

/**
 * An earlier pass typed this batch and only the Enter failed: press Enter, never type the text again (#89), and only
 * into the agent it was typed into (#108).
 */
async function enter(
  flow: InboxFlow,
  ref: SessionRef,
  typed: readonly QueuedMessage[],
  queued: readonly QueuedMessage[],
): Promise<FlushOutcome> {
  const first = typed[0];
  if (first === undefined) return "queued";
  const into = {
    ...(first.attempt?.agent !== undefined ? { agent: first.attempt.agent } : {}),
    ...(first.attempt?.pgid !== undefined ? { pgid: first.attempt.pgid } : {}),
  };
  const body = typed.map((m) => m.text).join("\n");
  const confirm = await flow.evidence.begin(ref, body);
  let submitted: SubmitResult;
  try {
    submitted = await flow.evidence.submitTyped(ref, into);
  } catch (e) {
    throw new DeliveryUncertain(e, true, into);
  }
  switch (afterSubmit(submitted)) {
    case "no-agent":
      return "no-agent";
    case "changed":
      await holdTyped(flow, ref, typed, "a different agent is in the pane than the one the text was typed into");
      return typed.length === queued.length ? "held" : "queued";
    case "verify":
      if (!(await confirm.landed()))
        return await unconfirmed(flow, ref, typed, confirm, into, "the Enter was accepted but the text is not a turn");
      flow.files.save(ref, typed);
      // Messages queued after the typed batch were not delivered by this Enter; they wait for the next pass.
      return typed.length === queued.length ? "delivered" : "queued";
  }
}

async function sendBody(
  flow: InboxFlow,
  ref: SessionRef,
  queued: readonly QueuedMessage[],
  fromBusy: boolean,
): Promise<FlushOutcome> {
  // Before a retry types anything: a copy that arrived since the failed attempt settles the batch instead of duplicating
  // it, and evidence that cannot be read now holds it. Only a still-empty baseline sends the body again.
  const earlier = await retried(flow, ref, queued);
  if (earlier !== undefined) return earlier;
  const body =
    queued.length === 1
      ? (queued[0]?.text ?? "")
      : `${queued.length} messages arrived while you were busy:\n\n` +
        queued.map((m, i) => `(${i + 1}) from ${m.from}:\n${m.text}`).join("\n\n");
  // Readiness came from the screen while the runtime still says working (hc gates on its own word): type as if working,
  // so hc's compare-and-send matches and a turn that started meanwhile keeps the message queued.
  const confirm = await flow.evidence.begin(ref, body);
  // Write ahead: a flush that dies after the runtime took the text must leave its attempt behind, or the next flush
  // types the body again. The next flush reconciles a sending record exactly like the attempt it was.
  flow.files.save(ref, queued, {
    at: flow.now(),
    state: "sending",
    tries: attemptTries(queued),
    ...(confirm.baseline === undefined ? {} : { baseline: confirm.baseline }),
  });
  const out = await flow.evidence.deliver(ref, body, fromBusy);
  const next = afterDelivery(out);
  switch (next.kind) {
    case "settle":
      if (!(await confirm.landed()))
        return await unconfirmed(
          flow,
          ref,
          queued,
          confirm,
          next.into,
          "the inject was accepted but the text is not a turn",
        );
      flow.files.save(ref, queued);
      return "delivered";
    case "unmark":
      flow.files.unmark(ref, queued);
      return next.outcome;
    case "record": {
      const e =
        next.into === undefined
          ? new DeliveryUncertain(next.failure, false)
          : new DeliveryUncertain(next.failure, true, next.into);
      await recordUncertain(flow, ref, queued, e);
      throw e;
    }
  }
}
