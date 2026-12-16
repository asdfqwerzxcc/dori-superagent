import type { Deps } from "./harness.ts";
import { readLeadSession } from "./lead-session.ts";
import { refFromText, refText } from "./refs.ts";

export async function repairStaleRoles(d: Deps): Promise<string[]> {
  const roles = d.store.roles();
  const notices: string[] = [];
  for (const [role, ref] of Object.entries(roles)) {
    if (ref === undefined) continue;
    try {
      const probe = await d.runtimes.for(ref).probe(ref);
      const dead = probe.status === "gone" || probe.status === "shell" || probe.liveness === "exited";
      if (!dead) continue;
      const why = probe.status === "gone" ? "pane not found" : "pane has no agent (shell/exited)";
      if (role === "lead") {
        const pointer = readLeadSession(d.store.root);
        const candidate = pointer !== undefined && pointer.ref !== refText(ref) ? refFromText(pointer.ref) : undefined;
        if (candidate !== undefined) {
          try {
            const next = await d.runtimes.for(candidate).probe(candidate);
            const nextDead = next.status === "gone" || next.status === "shell" || next.liveness === "exited";
            if (!nextDead) {
              d.store.setRole("lead", candidate);
              notices.push(`STALE lead=${refText(ref)}: ${why}; rebound to ${refText(candidate)}`);
              continue;
            }
          } catch {}
        }
      }
      if (role === "lead" || role === "duty") {
        d.store.clearRole(role);
        notices.push(`STALE ${role}=${refText(ref)}: ${why}; cleared role`);
      } else {
        notices.push(`STALE ${role}=${refText(ref)}: ${why}`);
      }
    } catch {
      notices.push(`UNVERIFIED ${role}=${refText(ref)}: its runtime did not answer`);
    }
  }
  return notices;
}
