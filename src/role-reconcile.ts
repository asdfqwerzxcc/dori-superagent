import type { Deps } from "./harness.ts";
import { readLeadSession } from "./lead-session.ts";
import { refFromText, refText } from "./refs.ts";

export async function repairStaleRoles(d: Deps): Promise<string[]> {
  const roles = d.store.roles();
  const notices: string[] = [];
  for (const [role, ref] of Object.entries(roles)) {
    if (ref === undefined) continue;
    try {
      const { status: st } = await d.runtimes.for(ref).probe(ref);
      if (st !== "gone") continue;
      if (role === "lead") {
        const pointer = readLeadSession(d.store.root);
        const candidate = pointer !== undefined && pointer.ref !== refText(ref) ? refFromText(pointer.ref) : undefined;
        if (candidate !== undefined) {
          try {
            const probe = await d.runtimes.for(candidate).probe(candidate);
            if (probe.status !== "gone") {
              d.store.setRole("lead", candidate);
              notices.push(`STALE lead=${refText(ref)}: pane not found; rebound to ${refText(candidate)}`);
              continue;
            }
          } catch {}
        }
      }
      if (role === "lead" || role === "duty") {
        d.store.clearRole(role);
        notices.push(`STALE ${role}=${refText(ref)}: pane not found; cleared role`);
      } else {
        notices.push(`STALE ${role}=${refText(ref)}: pane not found`);
      }
    } catch {
      notices.push(`UNVERIFIED ${role}=${refText(ref)}: its runtime did not answer`);
    }
  }
  return notices;
}
