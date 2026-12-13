// The notice channel: the one message a held batch owes the lead, and the durable marker that keeps it owed until it
// went out. The flow decides when a batch owes a notice; this only delivers the words and clears the marker.
import { failureDetail } from "./delivery.ts";
import type { InboxFiles, InboxNotice } from "./inbox-flow.ts";
import { NOTICE_FROM } from "./inbox-flow.ts";
import { refText } from "./refs.ts";
import type { SessionRef } from "./runtime/types.ts";
import type { QueuedMessage } from "./store-types.ts";

/** Tells the lead. `undefined` (no lead registered, or a stale one) is a definite "not delivered". */
export type Tell = (text: string, from: string) => Promise<"DELIVERED" | "QUEUED" | undefined>;

/** The notice a held batch owes: every message named by sender and queued time, never its text. */
export function noticeText(ref: SessionRef, batch: readonly QueuedMessage[], why: string): string {
  const paneId = refText(ref);
  const which = batch.map((m) => `from ${m.from} queued ${new Date(m.at).toISOString()}`).join(", ");
  return (
    `[DELIVERY-AMBIGUOUS ${paneId}] ${batch.length} message(s) (${which}) may or may not have reached the pane; ${why}. ` +
    `Held and not resent. Check the pane and see dori inbox list ${paneId}: if it did not arrive, dori inbox resend ${paneId} <index>; if it did, dori inbox ack ${paneId} <index>.`
  );
}

/**
 * Sends one owed notice and clears its durable marker once the lead took it. Only DELIVERED and QUEUED mean it went out;
 * undefined is not a delivery, so the notice stays owed and is retried. The crash window between the send and the clear
 * is at-least-once by choice: a marker left behind repeats the same text, which adds no information, while at-most-once
 * could drop the only notice and leave a message stuck forever.
 */
export function inboxNotice(files: InboxFiles, tell: Tell): InboxNotice {
  const send = async (ref: SessionRef, text: string): Promise<void> => {
    try {
      const answer = await tell(text, NOTICE_FROM);
      if (answer === undefined) return;
      files.noticeSent(ref, text);
    } catch (err) {
      process.stderr.write(
        `dori: telling the lead about the ambiguous delivery to ${refText(ref)} failed too (${failureDetail(err)}); the notice stays owed and the next flush retries it\n`,
      );
    }
  };
  return {
    owed: async (ref, held) => {
      const texts = new Set(held.flatMap((m) => (m.attempt?.notice === undefined ? [] : [m.attempt.notice.text])));
      for (const text of texts) await send(ref, text);
    },
    send,
  };
}
