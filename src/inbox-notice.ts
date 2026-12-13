// The two ways a batch ends up held, and the one notice the lead gets about it. Split from inbox.ts for the 250-line
// rule. The notice is sent through a `Tell` the caller passes in, so this module never imports inbox.ts back.
import { type DeliveryUncertain, failureDetail } from "./delivery.ts";
import type { Deps } from "./harness.ts";
import { settleInbox } from "./inbox-settle.ts";
import { refText } from "./refs.ts";
import type { SessionRef } from "./runtime/types.ts";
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
