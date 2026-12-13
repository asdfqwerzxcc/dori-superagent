// The one place an inbox batch is dropped or marked, split out of inbox.ts for the 250-line rule.
import type { Deps } from "./harness.ts";
import type { SessionRef } from "./runtime/types.ts";
import type { DeliveryAttempt, QueuedMessage } from "./store-types.ts";

/**
 * Re-reads the inbox and drops the batch (delivered) or marks it with the failed attempt; messages queued meanwhile stay.
 */
export function settleInbox(
  d: Deps,
  ref: SessionRef,
  batch: readonly QueuedMessage[],
  attempt?: DeliveryAttempt,
): void {
  const left = [...batch];
  const rest = d.store.queued(ref).flatMap((m) => {
    const i = left.findIndex((b) => b.at === m.at && b.from === m.from && b.text === m.text);
    if (i < 0) return [m];
    left.splice(i, 1);
    return attempt ? [{ ...m, attempt }] : [];
  });
  d.store.saveInbox(ref, rest);
}

/** Takes the attempt mark off a batch the runtime never took: those messages are queued exactly as they were. */
export function clearAttempt(d: Deps, ref: SessionRef, batch: readonly QueuedMessage[]): void {
  const left = [...batch];
  d.store.saveInbox(
    ref,
    d.store.queued(ref).flatMap((m) => {
      const i = left.findIndex((b) => b.at === m.at && b.from === m.from && b.text === m.text);
      if (i < 0) return [m];
      left.splice(i, 1);
      const { attempt: _, ...fresh } = m;
      return [fresh];
    }),
  );
}
