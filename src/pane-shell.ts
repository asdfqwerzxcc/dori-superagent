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

/**
 * One PowerShell word: a line of a multi-line argument is rebuilt in the pane, because typed input reaches a Windows
 * console a line at a time and a multi-line paste arrives there in reverse order.
 */
const psWord = (text: string): string =>
  text.includes("\n")
    ? `(@(${text
        .split("\n")
        .map((line) => quote(line, "powershell"))
        .join(",")}) -join [char]10)`
    : quote(text, "powershell");

/**
 * A lane's start line in the shell its terminal runs: PowerShell takes `& 'exe'` with every word quoted, sh keeps the
 * POSIX `exe 'arg'` form. A multi-line kickoff is one line here whatever the shell: PowerShell joins its lines back.
 */
export function laneCommand(exe: string, argv: readonly string[], shell: PaneShell): string {
  return shell === "powershell"
    ? `& ${[exe, ...argv].map(psWord).join(" ")}`
    : `${exe} ${argv.map((a) => quote(a, "sh")).join(" ")}`;
}
