import type { Deps } from "./harness.ts";
import { readLeadSession } from "./lead-session.ts";
import { refFromText, refText } from "./refs.ts";
import type { SessionRef } from "./runtime/types.ts";

/** Adopt a live pane named by state/lead-session.json when roles.json lost the lead role. */
export async function adoptPointerLead(d: Deps): Promise<SessionRef | undefined> {
  const pointer = readLeadSession(d.store.root);
  const candidate = pointer === undefined ? undefined : refFromText(pointer.ref);
  if (candidate === undefined) return undefined;
  try {
    const probe = await d.runtimes.for(candidate).probe(candidate);
    const live =
      probe.status !== "gone" &&
      !(probe.status === "shell" && probe.liveness !== "alive" && probe.liveness !== "doubt");
    if (!live) return undefined;
    d.store.setRole("lead", candidate);
    console.log(`UP lead adopted ${refText(candidate)} from the session pointer`);
    return candidate;
  } catch {
    return undefined;
  }
}
