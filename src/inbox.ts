import { DeliveryUncertain } from "./delivery.ts";
import type { Deps } from "./harness.ts";
import { inboxEvidence } from "./inbox-evidence.ts";
import { inboxFiles } from "./inbox-files.ts";
import type { FlushOutcome } from "./inbox-flow.ts";
import { flush } from "./inbox-flow-run.ts";
import { inboxLock } from "./inbox-lock.ts";
import { inboxNotice } from "./inbox-notice.ts";
import type { SessionRef } from "./runtime/types.ts";
import { resolveLiveTarget, StaleRole } from "./target.ts";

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

/** One flush of a session against the real ports. The flow owns every transition; this only wires the four. */
export async function flushInbox(d: Deps, from: SessionRef): Promise<FlushOutcome> {
  const files = inboxFiles(d.store);
  return flush(
    {
      now: d.now,
      files,
      lock: inboxLock(d.store),
      evidence: inboxEvidence(d),
      notice: inboxNotice(files, (text, from) => tellLead(d, text, from)),
    },
    from,
  );
}
