// Which shell a machine reached with `hc run --on` has, asked of that machine: the OS first, then the shell that OS's
// pane runs.
import type { Exec } from "../exec.ts";
import { hcCall } from "./exec.ts";

/** The shell a remote machine runs: a POSIX `sh` (the v1 `--on` contract), or PowerShell on Windows. */
export type RemoteShell = "sh" | "powershell";
/** The `RemoteShell` marker `createArgv` reads to build the PowerShell program instead of the POSIX `env` one. */
export const POWERSHELL: RemoteShell = "powershell";

/** Seconds either probe may take; a probe has the machine name its OS, it runs no work. */
const PROBE_TIMEOUT = "20";
/** How much of a probe's answer the log keeps: enough to recognize the OS, not a whole banner. */
const EVIDENCE_MAX = 120;

type Probe = { readonly shell: RemoteShell; readonly argv: readonly string[]; readonly label: string };

/**
 * The OS probes, asked in this order: `cmd /c ver` answers only on Windows, `uname -s` only on a POSIX machine. A
 * program's presence decides nothing: a Windows machine with Git bash installed answers `sh` too, yet its pane runs
 * PowerShell, and a kickoff quoted for sh never runs there. So an OS that cannot name itself is a refusal, never a
 * guess from the binaries around.
 */
const PROBES: readonly Probe[] = [
  { shell: POWERSHELL, argv: ["cmd", "/c", "ver"], label: "cmd /c ver" },
  { shell: "sh", argv: ["uname", "-s"], label: "uname -s" },
];

/** The shell a machine runs, and the probe that established it: the evidence a start records. */
export type ShellDetection = { readonly shell: RemoteShell; readonly evidence: string };

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The first non-empty line a probe printed (hc answers base64), capped: a banner names the OS, and nothing more is kept. */
function answer(result: Record<string, unknown>): string {
  const text = Buffer.from(str(result["stdout"]) ?? "", "base64").toString("utf8");
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "");
  return (line ?? "").slice(0, EVIDENCE_MAX);
}

/** An absolute path, POSIX (`/Users/t`) or Windows (`C:\Users\t`): anything else is no home a lane may start in. */
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\/)/;

/**
 * The shell `hc run --on <machine>` should start, asked of the machine itself: `cmd /c ver` means Windows and its
 * PowerShell pane, otherwise `uname -s` means a POSIX machine and its sh pane. Neither answering is a refusal naming
 * both probes and their errors: a silent fallback would open a terminal that dies at once with no clue why.
 */
export async function detectRemoteShell(exec: Exec, machine: string): Promise<ShellDetection> {
  const failures: string[] = [];
  for (const probe of PROBES) {
    try {
      const result = await hcCall(exec, ["exec", "--on", machine, "--timeout", PROBE_TIMEOUT, "--", ...probe.argv]);
      const said = answer(result);
      return {
        shell: probe.shell,
        evidence: said === "" ? probe.label : `${probe.label} answered ${JSON.stringify(said)}`,
      };
    } catch (e) {
      failures.push(`${probe.label} (${why(e)})`);
    }
  }
  throw new Error(`no remote shell on ${machine}: tried ${failures.join("; ")}`);
}

/** The program that prints a machine's home in the shell that machine runs. */
const HOME_PROGRAM: Readonly<Record<RemoteShell, readonly string[]>> = {
  sh: ["sh", "-c", 'printf %s "$HOME"'],
  powershell: ["powershell", "-NoProfile", "-Command", "Write-Output $env:USERPROFILE"],
};

/**
 * The home `hc run` starts a program in on `machine`, asked there: hc expands no `~` on another machine and `--cwd ~` is
 * os error 267 on Windows, so a lane there records this absolute path and passes it to `--cwd`. An answer that is not an
 * absolute path is a refusal: a guessed home would start the lane where it does not belong.
 */
export async function remoteHome(exec: Exec, machine: string, shell: RemoteShell): Promise<string> {
  const result = await hcCall(exec, [
    "exec",
    "--on",
    machine,
    "--timeout",
    PROBE_TIMEOUT,
    "--",
    ...HOME_PROGRAM[shell],
  ]);
  const home = Buffer.from(str(result["stdout"]) ?? "", "base64")
    .toString("utf8")
    .trim();
  if (!ABSOLUTE.test(home)) throw new Error(`no remote home on ${machine}: ${shell} answered ${JSON.stringify(home)}`);
  return home;
}
