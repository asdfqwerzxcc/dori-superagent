import type { Pane } from "./fake.ts";

/** `pane list` rows for the fake world, in insertion order, with herdr's own field names. */
export const paneList = (panes: Map<string, Pane>): Record<string, unknown>[] =>
  [...panes.entries()].map(([paneId, p]) => ({
    pane_id: paneId,
    workspace_id: paneId.split(":")[0] ?? "w1",
    tab_id: `t:${paneId}`,
    agent: p.status === "shell" ? null : (p.agent ?? "pi"),
    agent_status: p.status,
    cwd: p.cwd ?? "",
    title: p.status === "shell" ? "" : (p.agent ?? "pi"),
  }));
