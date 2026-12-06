import type { SendResult } from "./inbox.ts";
import { Refusal } from "./refusal.ts";
import { USAGE } from "./cli-usage.ts";

export { USAGE };

/** Every subcommand main() knows; an unknown word still prints the usage, and only these touch the usage ping. */
export const COMMANDS: ReadonlySet<string> = new Set([
  "up",
  "role",
  "start",
  "report",
  "ready",
  "send",
  "inbox",
  "duty",
  "review",
  "merge",
  "done",
  "bundle",
  "worktrees",
  "sweep",
  "status",
  "loop",
  "backlog",
  "board",
  "sop",
  "labels",
  "stale",
  "migrate",
  "build",
  "restart",
  "lead-restart",
  "plugin",
  "remote",
  "agent",
  "link",
  "devices",
  "exec",
  "doctor",
  "tests",
]);

/** Prints the line for a delivery that did not land now and returns the exit code: HELD 3, everything else 0. */
export function deliveryOutcome(result: SendResult | undefined, target: string): number {
  if (result === "HELD") {
    console.log(`HELD ${target}: delivery may or may not have reached the pane; do not resend`);
    return 3;
  }
  if (result === "QUEUED") console.log(`QUEUED ${target}`);
  return 0;
}

export type Args = { pos: string[]; flags: Map<string, string[]> };

// Flags that never take a value. Every other flag takes the next argument verbatim, even one starting with "--", so a
// relayed value such as `--from "$SENDER"` or `--text "$MSG"` can never turn into a flag like --to-shell (#66).
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "once",
  "force",
  "drop",
  "rebase",
  "dry-run",
  "to-shell",
  "all",
  "resume",
  "help",
  "apply",
  "replace",
  "json",
  "online",
  "ready",
  "post",
  "attest",
  "restart",
  // Removed review flags stay boolean so `dori review --job` is refused by name, never read as a flag with a value.
  "legacy-kill",
  "background",
  "job",
  "list",
  // Internal lead-restart worker flag: boolean, with --marker/--go/--go-timeout-ms as its value flags.
  "swap-worker",
]);

export function parse(argv: readonly string[]): Args {
  const pos: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    // --interval=60 is --interval 60; read whole, it would be a flag nobody reads that swallows the next argument.
    const eq = a.indexOf("=");
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (eq >= 0 && BOOLEAN_FLAGS.has(name)) throw new Refusal(`--${name} takes no value`);
    // A value flag at the very end (--text $MSG with MSG unset) has no value; reading it as "true" would send that word.
    const value = eq >= 0 ? a.slice(eq + 1) : BOOLEAN_FLAGS.has(name) ? "true" : argv[++i];
    if (value === undefined) throw new Refusal(`--${name} needs a value`);
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { pos, flags };
}

export const one = (a: Args, f: string): string | undefined => a.flags.get(f)?.at(-1);
export const need = (v: string | undefined, what: string): string => {
  if (!v) throw new Refusal(`missing ${what}\n\n${USAGE}`);
  return v;
};

export async function textOf(a: Args): Promise<string> {
  const given = one(a, "text");
  if (given === undefined && process.stdin.isTTY) throw new Refusal("give --text or pipe the message on stdin");
  const text = given ?? (await Bun.stdin.text()).trim();
  // An unset variable (--text "$MSG") or an empty pipe would type a blank message into the pane and print DELIVERED.
  if (!text.trim()) throw new Refusal("the message is empty: give --text or pipe the message on stdin");
  return text;
}
