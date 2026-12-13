// The two ways a batch ends up held, and the one notice the lead gets about it. Split from inbox.ts for the 250-line
// rule. The notice is sent through a `Tell` the caller passes in, so this module never imports inbox.ts back.
import { DeliveryUncertain, failureDetail } from "./delivery.ts";
import type { Deps } from "./harness.ts";
import { type Confirmation, lateCopy } from "./inbox-confirm.ts";
import { settleInbox } from "./inbox-settle.ts";
import { refText } from "./refs.ts";
import type { AgentIdentity, SessionRef, SessionRuntime } from "./runtime/types.ts";
import type { QueuedMessage } from "./store-types.ts";

export const NOTICE_FROM = "dori-delivery";

/** Tells the lead, supplied by inbox.ts: `tellLead` cannot be imported here without an import cycle. */
export type Tell = (text: string, from: string) => Promise<"DELIVERED" | "QUEUED" | undefined>;

/** Typed text whose agent left or changed (#108): it may sit in a lost input, so it is held like an ambiguous batch. */
export async function holdTyped(
  d: Deps,
  ref: SessionRef,
  typed: readonly QueuedMessage[],
  why: string,
  tell: Tell,
): Promise<void> {
  settleInbox(d, ref, typed, { at: d.now(), state: "ambiguous", detail: why });
  await noticeHeld(ref, typed, why, tell);
}

export async function noticeHeld(
  ref: SessionRef,
  batch: readonly QueuedMessage[],
  why: string,
  tell: Tell,
): Promise<void> {
  if (batch.every((m) => m.from === NOTICE_FROM)) return;
  const paneId = refText(ref);
  const which = batch.map((m) => `from ${m.from} queued ${new Date(m.at).toISOString()}`).join(", ");
  const text =
    `[DELIVERY-AMBIGUOUS ${paneId}] ${batch.length} message(s) (${which}) may or may not have reached the pane; ${why}. ` +
    `Held and not resent. Check the pane and see dori inbox list ${paneId}: if it did not arrive, dori inbox resend ${paneId} <index>; if it did, dori inbox ack ${paneId} <index>.`;
  try {
    await tell(text, NOTICE_FROM);
  } catch (err) {
    process.stderr.write(
      `dori: telling the lead about the ambiguous delivery to ${paneId} failed too (${failureDetail(err)}); the notice is kept in the lead's inbox\n`,
    );
  }
}

/**
 * Records an uncertain delivery on the queued messages. Typed text only waits for its Enter; an ambiguous batch is held
 * and the lead is told once, and held messages are never resent, so the notice is never repeated. A notice that itself
 * fails ambiguously is held without another notice, so this cannot loop.
 */
export async function recordUncertain(
  d: Deps,
  ref: SessionRef,
  batch: readonly QueuedMessage[],
  e: DeliveryUncertain,
  runtime: string,
  tell: Tell,
): Promise<void> {
  const detail = failureDetail(e);
  settleInbox(d, ref, batch, {
    at: d.now(),
    state: e.typed ? "typed" : "ambiguous",
    detail,
    ...(e.typed ? e.agent : {}),
  });
  if (!e.typed) await noticeHeld(ref, batch, `${runtime} said: ${detail}`, tell);
}

/**
 * A delivery the runtime accepted but no evidence shows as a turn is never settled as delivered. The batch keeps a way
 * forward, and a bounded one: with the body still in the pane's draft only the Enter is missing, so it stays typed (the
 * next flush presses Enter, never types again); typed text gone from the input may have been submitted, so it is held
 * for a person; a delivered body is typed once more while its evidence can be read, then held. Evidence that cannot be
 * read at all (the composer box top is off screen), or a type a dead flush already made, is held at once.
 */
export async function unconfirmed(
  d: Deps,
  ref: SessionRef,
  batch: readonly QueuedMessage[],
  confirm: Confirmation,
  into: AgentIdentity | undefined,
  runtime: string,
  why: string,
  tell: Tell,
): Promise<"queued" | "held"> {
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
  const typed = batch.some((m) => m.attempt?.state === "retry" || m.attempt?.state === "sending");
  if (unreadable !== undefined || typed) {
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

/**
 * A batch whose first attempt found no evidence, before it is typed again: the evidence of THAT attempt decides. A copy
 * that arrived since settles the batch as delivered with nothing typed; evidence that cannot be read now holds it; an
 * in-flight record left by a flush that died counts as the attempt it was, and once that was the budget's one retry the
 * batch is held. Only a baseline that still shows nothing lets the caller send again, with a fresh baseline of its own.
 * undefined: send.
 */
export async function retriedBatch(
  d: Deps,
  rt: SessionRuntime,
  ref: SessionRef,
  queued: readonly QueuedMessage[],
  tell: Tell,
): Promise<"delivered" | "queued" | "held" | undefined> {
  const retried = queued.filter((m) => m.attempt?.state === "retry" || m.attempt?.state === "sending");
  if (retried.length === 0) return undefined;
  const arrived: QueuedMessage[] = [];
  let doubt = false;
  let spent = false;
  for (const m of retried) {
    const copy = m.attempt?.baseline === undefined ? undefined : await lateCopy(rt, ref, m.attempt.baseline);
    if (copy === undefined) doubt = true;
    else if (copy) arrived.push(m);
    else if (m.attempt?.state === "sending" && (m.attempt.tries ?? 1) >= 2) spent = true;
  }
  if (arrived.length > 0) {
    settleInbox(d, ref, arrived);
    return arrived.length === queued.length ? "delivered" : "queued";
  }
  if (spent) {
    const why = "the retry this body got while the last flush died never showed it";
    await recordUncertain(d, ref, queued, new DeliveryUncertain(why, false), rt.kind, tell);
    process.stderr.write(`dori: inbox ${refText(ref)} delivery unconfirmed: ${why}; held, not resent\n`);
    return "held";
  }
  if (!doubt) return undefined;
  const why = "the pane cannot be read to tell whether the first copy arrived";
  await recordUncertain(d, ref, queued, new DeliveryUncertain(why, false), rt.kind, tell);
  process.stderr.write(`dori: inbox ${refText(ref)} delivery unconfirmed: ${why}; held, not resent\n`);
  return "held";
}
