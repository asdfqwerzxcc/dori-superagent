// The session port: the readiness gate, the evidence a delivery is confirmed against, and the two ways text goes in.
// Everything here reads or writes the runtime; the flow only sees the port.
import type { Deps } from "./harness.ts";
import { beginConfirmation, lateCopy } from "./inbox-confirm.ts";
import type { InboxEvidence } from "./inbox-flow.ts";
import { inboxReadiness } from "./inbox-readiness.ts";
import type { SessionRef } from "./runtime/types.ts";

export function inboxEvidence(d: Deps): InboxEvidence {
  return {
    kind: (ref) => d.runtimes.for(ref).kind,
    gate: async (ref: SessionRef, waiting: number) => {
      const rt = d.runtimes.for(ref);
      return inboxReadiness(d, ref, (await rt.probe(ref)).status, waiting);
    },
    begin: (ref, body) => beginConfirmation(d, d.runtimes.for(ref), ref, body),
    lateCopy: (ref, baseline) => lateCopy(d.runtimes.for(ref), ref, baseline),
    deliver: (ref, body, fromBusy) =>
      d.runtimes.for(ref).deliver(ref, body, fromBusy ? { when: "working" } : undefined),
    submitTyped: (ref, into) => d.runtimes.for(ref).submitTyped(ref, into),
  };
}
