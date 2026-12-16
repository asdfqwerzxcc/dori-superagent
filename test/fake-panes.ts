import type { AgentStatus } from "../src/runtime/types.ts";

/**
 * `screen` is what `pane read` returns; undefined makes the read fail. `agent` is the agent name `pane get` reports
 * (default "pi"), `pgid` the foreground process group `pane process-info` reports (default 101).
 * A pane that models omo's own layout sets `transcript` (and `draft` while text sits in the input): reading it renders
 * the transcript, the composer box and the footer, so a test can tell a submitted turn from a draft.
 */
export type Pane = {
  status: AgentStatus;
  received: string[];
  ran: string[];
  screen?: string | undefined;
  transcript?: string[];
  draft?: string;
  /** The prompt/Enter exits 0 but the TUI discards it: no turn appears, and an Enter never submits the draft. */
  swallow?: boolean;
  foreground?: string | { name: string; argv: string[] }[] | undefined;
  agent?: string;
  pgid?: number;
  cwd?: string;
  shellPid?: number;
  title?: string;
};

const WIDTH = 60;
const BORDER = "─".repeat(WIDTH);

/** omo's screen: the transcript turns, then the composer box (the draft inside it when there is one) and the footer. */
export const omoPane = (turns: readonly string[], draft: string | undefined, now = 0): string => {
  const [head = "❯", ...rest] = draft === undefined ? ["❯"] : draft.split("\n");
  const input = [`❯ ${head}`.trimEnd(), ...rest.map((line) => `  ${line}`)];
  const age = `${Math.floor(now / 60_000)}m ago`;
  return [...turns, BORDER, ...input, BORDER, "~/w • CH99% • $0.00", "(😺 OmO Native by Q Kim) done", age].join("\n");
};

/** The same screen with one submitted turn added: what a landed inject looks like above the composer. */
export const echoTurn = (screen: string, text: string): string => {
  const lines = screen.split("\n");
  const input = lines.findLastIndex((line) => line.startsWith("❯"));
  if (input < 0) return [...lines, ` ${text}`].join("\n");
  let top = input;
  for (let i = input - 1; i >= 0; i--)
    if (/─{10,}/.test(lines[i] ?? "")) {
      top = i;
      break;
    }
  return [...lines.slice(0, top), ` ${text}`, ...lines.slice(top)].join("\n");
};

/**
 * What a pane's `read` returns. A pane that names no screen still reads as an omo screen with the turns it took, so a
 * delivery is seen landing the way the real TUI shows it; a pane with an explicit `screen` keeps that base and gets
 * its taken turns above the composer. An explicit `screen: undefined` still means an unreadable pane.
 */
/** The turns a pane shows above its composer: its transcript, or what it took, minus text still in the draft. */
const turnsOf = (pane: { transcript?: string[]; draft?: string; readonly received: readonly string[] }): string[] => {
  if (pane.transcript !== undefined) return pane.transcript;
  const turns = pane.received.map((text) => ` ${text.trimStart()}`);
  if (pane.draft !== undefined && turns.at(-1)?.trim() === pane.draft.trim()) turns.pop();
  return turns;
};

export const paneScreen = (pane: {
  screen?: string | undefined;
  transcript?: string[];
  draft?: string;
  readonly received: readonly string[];
  now?: number;
}): string | undefined => {
  if (Object.hasOwn(pane, "screen") && pane.screen === undefined) return undefined;
  if (pane.transcript !== undefined || pane.draft !== undefined) return omoPane(turnsOf(pane), pane.draft, pane.now);
  const turns = turnsOf(pane);
  if (pane.screen === undefined) return omoPane(turns, undefined, pane.now);
  return turns.reduce((screen, turn) => echoTurn(screen, turn.trimStart()), pane.screen);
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
    title: p.title ?? (p.status === "shell" ? "" : (p.agent ?? "pi")),
  }));
