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
