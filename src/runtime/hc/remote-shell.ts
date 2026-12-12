// Which shell a machine reached with `hc run --on` has, asked of that machine: one `hc exec` probe per candidate.
import type { Exec } from "../exec.ts";
import { hcCall } from "./exec.ts";

/** The shell a remote machine runs: a POSIX `sh` (the v1 `--on` contract), or PowerShell on Windows. */
export type RemoteShell = "sh" | "powershell";
/** The `RemoteShell` marker `createArgv` reads to build the PowerShell program instead of the POSIX `env` one. */
export const POWERSHELL: RemoteShell = "powershell";

/** Seconds either probe may take; a probe checks that a program starts, it runs no work. */
const PROBE_TIMEOUT = "20";

type Candidate = { readonly shell: RemoteShell; readonly argv: readonly string[]; readonly label: string };

const CANDIDATES: readonly Candidate[] = [
  { shell: "sh", argv: ["sh", "-c", "true"], label: "sh -c true" },
  {
    shell: POWERSHELL,
    argv: ["powershell", "-NoProfile", "-Command", "exit 0"],
    label: "powershell -NoProfile -Command",
  },
];

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** An absolute path, POSIX (`/Users/t`) or Windows (`C:\Users\t`): anything else is no home a lane may start in. */
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\/)/;

/**
 * The shell `hc run --on <machine>` should start, asked of the machine itself: `sh -c true` first (every POSIX
 * machine, the v1 contract), else `powershell -NoProfile -Command` (a Windows machine). Neither answering is a refusal
 * naming both probes and their errors: a silent fallback would open a terminal that dies at once with no clue why.
 */
export async function remoteShell(exec: Exec, machine: string): Promise<RemoteShell> {
  const failures: string[] = [];
  for (const candidate of CANDIDATES) {
    try {
      await hcCall(exec, ["exec", "--on", machine, "--timeout", PROBE_TIMEOUT, "--", ...candidate.argv]);
      return candidate.shell;
    } catch (e) {
      failures.push(`${candidate.label} (${why(e)})`);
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
