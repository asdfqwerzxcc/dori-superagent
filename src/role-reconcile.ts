import type { Deps } from "./harness.ts";
import { dutyStarting } from "./duty-starting.ts";
import { leadRestartBusy } from "./lead-restart-busy.ts";
import { leadStarting } from "./lead-starting.ts";
import { readLeadSession } from "./lead-session.ts";
import { refFromText, refText } from "./refs.ts";

export async function repairStaleRoles(d: Deps): Promise<string[]> {
  const roles = d.store.roles();
  const notices: string[] = [];
  const root = d.store.root;
  const leadGrace = leadStarting(root).starting || leadRestartBusy(root);
  const dutyGrace = dutyStarting(root).starting;
  for (const [role, ref] of Object.entries(roles)) {
    if (ref === undefined) continue;
    if (role === "lead" && leadGrace) continue;
    if (role === "duty" && dutyGrace) continue;
    try {
      const probe = await d.runtimes.for(ref).probe(ref);
      const agentRole = role === "lead" || role === "duty";
      // Only lead/duty must hold an agent. A pane-mode loop pane is a deliberate shell (dori duty/loop), so its shell
      // word is healthy. For an agent role, a shell word is stale only when the tree does not prove the pane alive.
      const dead =
        probe.status === "gone" ||
        (agentRole && probe.liveness === "exited") ||
        (agentRole && probe.status === "shell" && probe.liveness !== "alive" && probe.liveness !== "doubt");
      if (!dead) continue;
      const why = probe.status === "gone" ? "pane not found" : "pane has no agent (shell/exited)";
      if (role === "lead") {
        const pointer = readLeadSession(d.store.root);
        const candidate = pointer !== undefined && pointer.ref !== refText(ref) ? refFromText(pointer.ref) : undefined;
        if (candidate !== undefined) {
          try {
            const next = await d.runtimes.for(candidate).probe(candidate);
            const nextDead =
              next.status === "gone" ||
              next.liveness === "exited" ||
              (next.status === "shell" && next.liveness !== "alive" && next.liveness !== "doubt");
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
