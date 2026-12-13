// The held states of the inbox flow: the evidence a failed attempt left, read in the order the decision needs it, and
// the writes that carry the flow's decision out — the queue mark, and the one notice the lead is owed.
import { DeliveryUncertain, failureDetail } from "./delivery.ts";
import type { Confirmation } from "./inbox-confirm.ts";
import {
  afterRetry,
  afterUnconfirmed,
  type AttemptFacts,
  type FlushOutcome,
  type HeldReason,
  type InboxFlow,
  noticeOwed,
} from "./inbox-flow.ts";
import { noticeText } from "./inbox-notice.ts";
import { refText } from "./refs.ts";
import type { AgentIdentity, SessionRef } from "./runtime/types.ts";
import type { QueuedMessage } from "./store-types.ts";

/**
 * A runtime-accepted delivery no evidence shows as a turn is never settled as delivered. `inbox-flow.ts` decides the
 * next state from these facts; this reads only what that branch needs (the draft for typed text, otherwise the pane).
 */
export async function unconfirmed(
  flow: InboxFlow,
  ref: SessionRef,
  batch: readonly QueuedMessage[],
  confirm: Confirmation,
  into: AgentIdentity | undefined,
  why: string,
): Promise<"queued" | "held"> {
  const facts = await attemptFacts(confirm, into, batch);
  const next = afterUnconfirmed(facts);
  switch (next.kind) {
    case "typed":
      await recordUncertain(flow, ref, batch, new DeliveryUncertain(why, true, next.into));
      log(ref, why, "kept typed, Enter only");
      return "queued";
    case "retry":
      flow.files.save(ref, batch, {
        at: flow.now(),
        state: "retry",
        detail: why,
        ...(confirm.baseline === undefined ? {} : { baseline: confirm.baseline }),
      });
      log(ref, why, "typed once more, then held");
      return "queued";
    case "held":
      await recordUncertain(flow, ref, batch, new DeliveryUncertain(heldWhy(next.reason, facts, why), false));
      log(ref, why, "held, not resent");
      return "held";
  }
}

async function attemptFacts(
  confirm: Confirmation,
  into: AgentIdentity | undefined,
  batch: readonly QueuedMessage[],
): Promise<AttemptFacts> {
  if (!confirm.confirmable) return { confirmable: false, pending: false, tried: false };
  if (into !== undefined) return { confirmable: true, into, pending: await confirm.pending(), tried: false };
  const unreadable = await confirm.unreadable();
  const tried = batch.some((m) => m.attempt?.state === "retry" || m.attempt?.state === "sending");
  return { confirmable: true, pending: false, tried, ...(unreadable === undefined ? {} : { unreadable }) };
}

function heldWhy(reason: HeldReason, facts: AttemptFacts, why: string): string {
  switch (reason) {
    case "unconfirmable":
      return `${why}; the body has no line long enough to confirm`;
    case "left-input":
      return `${why}; the typed text left the input`;
    case "unreadable":
      return `${why}; ${facts.unreadable ?? "the evidence cannot be read"}`;
    case "already-typed":
      return `${why} again`;
  }
}

const log = (ref: SessionRef, why: string, tail: string): void => {
  process.stderr.write(`dori: inbox ${refText(ref)} delivery unconfirmed: ${why}; ${tail}\n`);
};

/** A batch whose first attempt found no evidence, replayed through the retry switch before it is typed again. */
export async function retried(
  flow: InboxFlow,
  ref: SessionRef,
  queued: readonly QueuedMessage[],
): Promise<FlushOutcome | undefined> {
  const earlier = queued.filter((m) => m.attempt?.state === "retry" || m.attempt?.state === "sending");
  if (earlier.length === 0) return undefined;
  const arrived: QueuedMessage[] = [];
  let doubt = false;
  let spent = false;
  for (const m of earlier) {
    const copy = m.attempt?.baseline === undefined ? undefined : await flow.evidence.lateCopy(ref, m.attempt.baseline);
    if (copy === undefined) doubt = true;
    else if (copy) arrived.push(m);
    else if (m.attempt?.state === "sending" && m.attempt.tries !== 1) spent = true;
  }
  const next = afterRetry({ arrived: arrived.length, total: queued.length, spent, doubt });
  switch (next) {
    case "delivered":
    case "queued":
      flow.files.save(ref, arrived);
      return next;
    case "held":
      return await held(
        flow,
        ref,
        queued,
        spent
          ? "the retry this body got while the last flush died never showed it"
          : "the pane cannot be read to tell whether the first copy arrived",
      );
    case "send":
      return undefined;
  }
}

async function held(flow: InboxFlow, ref: SessionRef, batch: readonly QueuedMessage[], why: string): Promise<"held"> {
  await recordUncertain(flow, ref, batch, new DeliveryUncertain(why, false));
  log(ref, why, "held, not resent");
  return "held";
}

/** Typed text whose agent left or changed (#108): it may sit in a lost input, so it is held like an ambiguous batch. */
export async function holdTyped(
  flow: InboxFlow,
  ref: SessionRef,
  typed: readonly QueuedMessage[],
  why: string,
): Promise<void> {
  const text = noticeOwed(typed, noticeText(ref, typed, why));
  flow.files.save(ref, typed, {
    at: flow.now(),
    state: "ambiguous",
    detail: why,
    ...(text === undefined ? {} : { notice: { text } }),
  });
  if (text !== undefined) await flow.notice.send(ref, text);
}

/**
 * Records an uncertain delivery on the queued messages. Typed text only waits for its Enter; an ambiguous batch is held
 * and the lead is told once, and held messages are never resent. A notice that fails ambiguously is held without
 * another notice, so this cannot loop.
 */
export async function recordUncertain(
  flow: InboxFlow,
  ref: SessionRef,
  batch: readonly QueuedMessage[],
  e: DeliveryUncertain,
): Promise<void> {
  const detail = failureDetail(e);
  const text = e.typed
    ? undefined
    : noticeOwed(batch, noticeText(ref, batch, `${flow.evidence.kind(ref)} said: ${detail}`));
  flow.files.save(ref, batch, {
    at: flow.now(),
    state: e.typed ? "typed" : "ambiguous",
    detail,
    ...(e.typed ? e.agent : {}),
    ...(text === undefined ? {} : { notice: { text } }),
  });
  if (text !== undefined) await flow.notice.send(ref, text);
}
