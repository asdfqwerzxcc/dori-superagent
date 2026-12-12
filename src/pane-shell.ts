// One command line for a pane's own shell. herdr and hc panes are PowerShell on Windows and sh elsewhere.
// PowerShell reads a leading quoted path as a string literal, so a quoted executable needs its call operator.

import type { RuntimeKind } from "./runtime/types.ts";

/** The shell a pane's run/send types into: PowerShell on Windows herdr/hc panes, sh everywhere else. */
export type PaneShell = "powershell" | "sh";

/** The shell of a pane the runtime opens on this host. */
export const paneShellFor = (kind: RuntimeKind, platform: NodeJS.Platform = process.platform): PaneShell =>
  (kind === "herdr" || kind === "hc") && platform === "win32" ? "powershell" : "sh";

const quote = (text: string, shell: PaneShell): string =>
  shell === "powershell" ? `'${text.replaceAll("'", "''")}'` : `'${text.replaceAll("'", "'\\''")}'`;

/**
 * One command line for a pane's shell, every argument quoted so a path with spaces stays one word. PowerShell needs the
 * call operator before a quoted path; sh takes the same words directly.
 */
export function paneCommand(exe: string, argv: readonly string[], shell: PaneShell): string {
  const words = [exe, ...argv].map((a) => quote(a, shell)).join(" ");
  return shell === "powershell" ? `& ${words}` : words;
}
