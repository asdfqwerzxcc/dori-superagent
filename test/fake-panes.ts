import type { AgentStatus } from "../src/runtime/types.ts";

/**
 * `screen` is what `pane read` returns; undefined makes the read fail. `agent` is the agent name `pane get` reports
 * (default "pi"), `pgid` the foreground process group `pane process-info` reports (default 101).
 */
export type Pane = {
  status: AgentStatus;
  received: string[];
  ran: string[];
  screen?: string | undefined;
  foreground?: string | { name: string; argv: string[] }[] | undefined;
  agent?: string;
  pgid?: number;
  cwd?: string;
  shellPid?: number;
  /** Prompt/send-text exit 0 but the TUI discards the text: nothing is received and the screen never shows it. */
  swallow?: boolean;
};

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
