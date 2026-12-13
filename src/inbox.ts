import { DeliveryUncertain } from "./delivery.ts";
import type { Deps } from "./harness.ts";
import { beginConfirmation, type Confirmation } from "./inbox-confirm.ts";
import { holdTyped, recordUncertain, retriedBatch } from "./inbox-notice.ts";
import { settleInbox } from "./inbox-settle.ts";
import { inboxReadiness } from "./inbox-readiness.ts";
import { Refusal } from "./refusal.ts";
import { resolveLiveTarget, StaleRole } from "./target.ts";
import { refText } from "./refs.ts";
import type { AgentIdentity, AgentStatus, SessionRef } from "./runtime/types.ts";
import { migrating } from "./store-journal.ts";
import type { QueuedMessage } from "./store-types.ts";

// A session with no running agent (`shell`) is never ready: text typed into a bare shell runs as a command (#66).
// `error` waits like `blocked`: the agent needs a person before it reads anything.
const READY_TO_READ: readonly AgentStatus[] = ["idle", "done"];

export type SendResult = "DELIVERED" | "QUEUED" | "HELD";

/**
 * Delivers now when the pane can read; otherwise queues it for the duty loop (busy agents are never interrupted).
 * The command-line path: an uncertain delivery is a result, never an error (see settled).
 */
export async function send(d: Deps, target: string, text: string, from: string): Promise<SendResult> {
  return settled(sendOrThrow(d, target, text, from));
}

/** send for the duty and hourly loops: throws DeliveryUncertain, having recorded it, so they report the failure. */
export async function sendOrThrow(
  d: Deps,
  target: string,
  text: string,
  from: string,
): Promise<"DELIVERED" | "QUEUED"> {
  const ref = await resolveLiveTarget(d, target);
  d.store.enqueue(ref, { at: d.now(), from, text });
  return (await flushInbox(d, ref)) === "delivered" ? "DELIVERED" : "QUEUED";
}

/**
 * An uncertain delivery is already recorded on the queued message (#89), so on the command-line path it is a result:
 * a sender who saw a failure would send again. `HELD`: it may or may not have reached the pane and is not resent.
 * `QUEUED`: typed text that only waits for its Enter.
 */
export async function settled<T extends SendResult | undefined>(delivery: Promise<T>): Promise<T | "QUEUED" | "HELD"> {
  try {
    return await delivery;
  } catch (e) {
    if (e instanceof DeliveryUncertain) return e.typed ? "QUEUED" : "HELD";
    throw e;
  }
}

/** The lead delivery's result, or undefined when no lead is registered. Throws DeliveryUncertain like sendOrThrow. */
export async function tellLead(d: Deps, text: string, from: string): Promise<"DELIVERED" | "QUEUED" | undefined> {
  if (!d.store.roles().lead) {
    process.stderr.write(`dori: no lead pane registered; message kept only in the lane log\n`);
    return undefined;
  }
  try {
    return await sendOrThrow(d, "lead", text, from);
  } catch (e) {
    // A notice must never fail a lane or a flush because the lead's pane died; the lane log keeps the text.
    if (!(e instanceof StaleRole)) throw e;
    process.stderr.write(`dori: the lead role is stale (${e.message}); message kept only in the lane log\n`);
    return undefined;
  }
}

/**
 * Delivers a session's queued messages as one batch. `held`: only messages held after an ambiguous delivery are left;
 * they wait for a person or the lead (#89). `queued` also when another flush of this session holds its inbox lock: one
 * flush per session at a time, across processes (#108). Throws DeliveryUncertain, having recorded the attempt on the
 * queued messages, when the batch may already have reached the session, and Refusal when the session is gone. A
 * session whose inbox was forwarded (a migration) is flushed at its new ref, old entries merged in first.
 */
export async function flushInbox(d: Deps, from: SessionRef): Promise<"delivered" | "queued" | "no-agent" | "held"> {
  const ref = d.store.forwardOf(from) ?? from;
  if (migrating(d.store.root, from) || migrating(d.store.root, ref)) return "queued";
  if (d.store.queued(ref).length === 0 && !d.store.forwardPending(ref)) return "delivered";
  const release = d.store.lockInbox(ref, d.now());
  if (!release) return "queued";
  try {
    d.store.mergeForwarded(ref);
    return await flushLocked(d, ref);
  } finally {
    release();
  }
}

async function flushLocked(d: Deps, ref: SessionRef): Promise<"delivered" | "queued" | "no-agent" | "held"> {
  // Re-read under the lock: the flush that held it may have delivered these meanwhile.
  const all = d.store.queued(ref);
  if (all.length === 0) return "delivered";
  const queued = all.filter((m) => m.attempt?.state !== "ambiguous");
  const rt = d.runtimes.for(ref);
  // The probe carries the #62 screen check on herdr: an omo with live monitors between turns reads idle.
  // Its live status is the readiness gate; a stale `working` lane record never holds a message this pane can read.
  const { status, fromBusy, hold } = await inboxReadiness(d, ref, (await rt.probe(ref)).status, queued.length);
  // Before the held check, so a gone session with only held messages says so instead of delivery-ambiguous forever (#108).
  if (status === "gone") throw new Refusal(`pane ${refText(ref)} is gone; ${all.length} message(s) kept in its inbox`);
  if (queued.length === 0) return "held";
  const typed = queued.filter((m) => m.attempt?.state === "typed");
  if (status === "shell") {
    // The agent the text was typed into is gone from the session: an Enter later would go to another agent's empty input.
    if (typed.length > 0)
      await holdTyped(d, ref, typed, "the agent left the pane before its Enter", (text, from) =>
        tellLead(d, text, from),
      );
    return "no-agent";
  }
  // A screen with no composer to type into takes nothing, whatever its word says. Enter-only retries are gated by the
  // draft check itself (pending), so a typed batch keeps its one chance.
  if (hold === true && typed.length === 0) return "queued";
  if (!READY_TO_READ.includes(status)) return "queued";
  const first = typed[0];
  if (first !== undefined) {
    // An earlier pass typed these and only the Enter failed: press Enter, never type them again (#89), and only into
    // the agent they were typed into (#108).
    const into = {
      ...(first.attempt?.agent !== undefined ? { agent: first.attempt.agent } : {}),
      ...(first.attempt?.pgid !== undefined ? { pgid: first.attempt.pgid } : {}),
    };
    let submitted: Awaited<ReturnType<typeof rt.submitTyped>>;
    const batchBody = typed.map((m) => m.text).join("\n");
    const confirm = await beginConfirmation(d, rt, ref, batchBody);
    try {
      submitted = await rt.submitTyped(ref, into);
    } catch (e) {
      throw new DeliveryUncertain(e, true, into);
    }
    if (submitted === "wait") return "no-agent";
    if (submitted === "changed") {
      await holdTyped(
        d,
        ref,
        typed,
        "a different agent is in the pane than the one the text was typed into",
        (text, from) => tellLead(d, text, from),
      );
      return typed.length === queued.length ? "held" : "queued";
    }
    if (!(await confirm.landed())) {
      return unconfirmed(d, ref, typed, confirm, into, rt.kind, "the Enter was accepted but the text is not a turn");
    }
    settleInbox(d, ref, typed);
    // Messages queued after the typed batch were not delivered by this Enter; they wait for the next pass.
    return typed.length === queued.length ? "delivered" : "queued";
  }
  // Before a retry types anything: a copy that arrived since the failed attempt settles the batch instead of duplicating
  // it, and evidence that cannot be read now holds it. Only a still-empty baseline sends the body again.
  const retried = await retriedBatch(d, rt, ref, queued, (text, from) => tellLead(d, text, from));
  if (retried !== undefined) return retried;
  const body =
    queued.length === 1
      ? (queued[0]?.text ?? "")
      : `${queued.length} messages arrived while you were busy:\n\n` +
        queued.map((m, i) => `(${i + 1}) from ${m.from}:\n${m.text}`).join("\n\n");
  // Readiness came from the screen while the runtime still says working (hc gates on its own word): type as if
  // working, so hc's compare-and-send matches and a turn that started meanwhile keeps the message queued.
  const confirm = await beginConfirmation(d, rt, ref, body);
  const out = await rt.deliver(ref, body, fromBusy ? { when: "working" } : undefined);
  switch (out.kind) {
    case "delivered":
      if (!(await confirm.landed())) {
        return unconfirmed(
          d,
          ref,
          queued,
          confirm,
          out.into,
          rt.kind,
          "the inject was accepted but the text is not a turn",
        );
      }
      settleInbox(d, ref, queued);
      return "delivered";
    case "no-agent":
      return "no-agent";
    case "not-ready":
      return "queued";
    case "typed":
    case "ambiguous": {
      const e =
        out.kind === "typed"
          ? new DeliveryUncertain(out.failure, true, out.into)
          : new DeliveryUncertain(out.failure, false);
      await recordUncertain(d, ref, queued, e, rt.kind, (text, from) => tellLead(d, text, from));
      throw e;
    }
  }
}

/**
 * A delivery the runtime accepted but no evidence shows as a turn is never settled as delivered. The batch keeps a way
 * forward, and a bounded one: with the body still in the pane's draft only the Enter is missing, so it stays typed (the
 * next flush presses Enter, never types again); typed text gone from the input may have been submitted, so it is held
 * for a person; a delivered body is typed once more while its evidence can be read, then held. Evidence that cannot be
 * read at all (the composer box top is off screen) is held at once: no read could ever show it landed.
 */
async function unconfirmed(
  d: Deps,
  ref: SessionRef,
  batch: readonly QueuedMessage[],
  confirm: Confirmation,
  into: AgentIdentity | undefined,
  runtime: string,
  why: string,
): Promise<"queued" | "held"> {
  const tell = (text: string, from: string) => tellLead(d, text, from);
  if (!confirm.confirmable) {
    // Nothing in this body can prove itself: retyping it would type the same words into the pane every tick.
    const e = new DeliveryUncertain(`${why}; the body has no line long enough to confirm`, false);
    await recordUncertain(d, ref, batch, e, runtime, tell);
    process.stderr.write(`dori: inbox ${refText(ref)} delivery unconfirmed: ${why}; held, not resent\n`);
    return "held";
  }
  if (into !== undefined) {
    if (await confirm.pending()) {
      await recordUncertain(d, ref, batch, new DeliveryUncertain(why, true, into), runtime, tell);
      process.stderr.write(`dori: inbox ${refText(ref)} delivery unconfirmed: ${why}; kept typed, Enter only\n`);
      return "queued";
    }
    const e = new DeliveryUncertain(`${why}; the typed text left the input`, false);
    await recordUncertain(d, ref, batch, e, runtime, tell);
    process.stderr.write(`dori: inbox ${refText(ref)} delivery unconfirmed: ${why}; held, not resent\n`);
    return "held";
  }
  const unreadable = await confirm.unreadable();
  if (unreadable !== undefined || batch.some((m) => m.attempt?.state === "retry")) {
    const e = new DeliveryUncertain(`${why}${unreadable === undefined ? " again" : `; ${unreadable}`}`, false);
    await recordUncertain(d, ref, batch, e, runtime, tell);
    process.stderr.write(`dori: inbox ${refText(ref)} delivery unconfirmed: ${why}; held, not resent\n`);
    return "held";
  }
  settleInbox(d, ref, batch, {
    at: d.now(),
    state: "retry",
    detail: why,
    ...(confirm.baseline === undefined ? {} : { baseline: confirm.baseline }),
  });
  process.stderr.write(`dori: inbox ${refText(ref)} delivery unconfirmed: ${why}; typed once more, then held\n`);
  return "queued";
}
