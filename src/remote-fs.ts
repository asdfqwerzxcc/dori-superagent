// Files on an hc machine, read from the hub: one `hc exec` per call, the answer base64 both ways so a path with
// spaces, a Windows console code page or a POSIX shell cannot mangle it. The checkout stamp is cached for a minute:
// duty asks every pass, and a walk of a lane's tree on every tick would cost more than the evidence is worth.

import type { Deps } from "./harness.ts";
import { hcCall } from "./runtime/hc/exec.ts";

/** Printed by a read that found no file: an absent report is a fact, never an error. */
const NO_FILE = "__DORI_NO_FILE__";
/** `hc exec` gives up after this many seconds; a machine that is slow or asleep answers no evidence, not a stall. */
const EXEC_TIMEOUT = "30";
/** How long one machine's checkout stamp is reused: shorter than duty's minute, so every pass sees a fresh walk. */
export const STAMP_CACHE_MS = 45_000;
/** The directories the local walk skips, so both stamps count the same files. */
const SKIP_DIRS = [".git", "node_modules", ".venv", "venv", "dist", "build", "target", "coverage", ".next", ".turbo"];

export type RemoteShell = "sh" | "powershell";

const stamps = new Map<string, { at: number; value: string | undefined }>();

/** Forgets every cached stamp: tests walk their own temporary roots, and a fresh process starts empty. */
export const clearRemoteFileCache = (): void => {
  stamps.clear();
};

const quoteFor = (text: string, shell: RemoteShell): string =>
  shell === "powershell" ? `'${text.replaceAll("'", "''")}'` : `'${text.replaceAll("'", "'\\''")}'`;

/** One program for the shell that machine runs, never a POSIX line typed into PowerShell. */
const program = (shell: RemoteShell, script: string, arg?: string): readonly string[] =>
  shell === "powershell"
    ? ["powershell", "-NoProfile", "-Command", script]
    : arg === undefined
      ? ["sh", "-c", script]
      : ["sh", "-c", script, "_", arg];

async function shellOn(d: Deps, machine: string): Promise<RemoteShell> {
  return (await d.runtimes.runtime("hc").remoteShell?.(machine)) ?? "sh";
}

/** The decoded stdout of one `hc exec --on machine -- argv`; a failed call throws (the caller decides what that means). */
async function runOn(d: Deps, machine: string, argv: readonly string[]): Promise<string> {
  const result = await hcCall(d.exec, ["exec", "--on", machine, "--timeout", EXEC_TIMEOUT, "--", ...argv]);
  if (result["truncated"] === true) return "";
  return Buffer.from(typeof result["stdout"] === "string" ? result["stdout"] : "", "base64").toString("utf8");
}

/**
 * The text of `path` on `machine`, or undefined when that machine has no such file. An unreadable file (permissions)
 * also answers undefined: the print fails, and the empty answer is no report rather than a reason to stall.
 */
export async function readRemoteFile(d: Deps, machine: string, path: string): Promise<string | undefined> {
  const shell = await shellOn(d, machine);
  const script =
    shell === "powershell"
      ? `$p=${quoteFor(path, shell)}; if (Test-Path -LiteralPath $p -PathType Leaf) { [Console]::Out.Write([Convert]::ToBase64String([IO.File]::ReadAllBytes($p))) } else { [Console]::Out.Write(${quoteFor(NO_FILE, shell)}) }`
      : `p=$1; if [ -f "$p" ]; then base64 < "$p" | tr -d '\\r\\n'; else printf %s ${NO_FILE}; fi`;
  const answer = (await runOn(d, machine, program(shell, script, path))).trim();
  if (answer === "" || answer === NO_FILE) return undefined;
  return Buffer.from(answer, "base64").toString("utf8");
}

/**
 * Deletes `path` on `machine`; true once it is gone (an absent path counts). The caller only needs to know whether the
 * file is still there, so any other answer is false and costs nothing.
 */
export async function removeRemoteFile(d: Deps, machine: string, path: string): Promise<boolean> {
  const shell = await shellOn(d, machine);
  const script =
    shell === "powershell"
      ? `$p=${quoteFor(path, shell)}; Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue; if (Test-Path -LiteralPath $p) { [Console]::Out.Write('STILL') } else { [Console]::Out.Write('GONE') }`
      : `p=$1; rm -f -- "$p" 2>/dev/null; if [ -e "$p" ]; then printf %s STILL; else printf %s GONE; fi`;
  return (await runOn(d, machine, program(shell, script, path))).trim() === "GONE";
}

/** The stamp program: how many files `root` holds and its newest mtime in ms, skipping what the local walk skips. */
function stampProgram(shell: RemoteShell, root: string): readonly string[] {
  if (shell === "powershell") {
    const skip = `[\\\\/](?:${SKIP_DIRS.map((n) => n.replaceAll(".", "\\.")).join("|")})[\\\\/]`;
    return program(
      shell,
      `$r=${quoteFor(root, shell)}; if (-not (Test-Path -LiteralPath $r -PathType Container)) { exit 0 }; ` +
        `$skip=${quoteFor(skip, shell)}; ` +
        `$f=@(Get-ChildItem -LiteralPath $r -Recurse -File -Force -ErrorAction SilentlyContinue | ` +
        `Where-Object { $_.FullName -notmatch $skip }); ` +
        `if ($f.Count -gt 0) { $m=($f | Measure-Object LastWriteTimeUtc -Maximum).Maximum; ` +
        `'{0}:{1}' -f $f.Count, ([DateTimeOffset]$m).ToUnixTimeMilliseconds() }`,
    );
  }
  // GNU and BSD `stat` take the mtime under different flags, so the machine's own `stat` picks one before the walk.
  const script =
    'root="$1"; ' +
    'if stat -c %Y "$root" >/dev/null 2>&1; then set -- -c %Y; else set -- -f %m; fi; ' +
    `find "$root" \\( ${SKIP_DIRS.map((n) => `-name ${n}`).join(" -o ")} \\) -prune -o -type f -print0 2>/dev/null | ` +
    'xargs -0 stat "$1" "$2" 2>/dev/null | ' +
    "awk 'NF{n++; if($1>m)m=$1} END{if(n>0) printf \"%d:%.0f\\n\", n, m*1000}'";
  return program(shell, script, root);
}

const STAMP = /^\d+:\d+$/;

/**
 * One signature of a checkout that lives on `machine`: file count and newest mtime, the same shape the local walk
 * produces. An unreachable machine, a slow walk or an unreadable tree answers undefined — no evidence either way —
 * and is cached briefly so the next pass does not retry a machine that just failed.
 */
export async function remoteCheckoutStamp(
  d: Deps,
  machine: string,
  root: string,
  now: number,
): Promise<string | undefined> {
  const key = `${machine}|${root}`;
  const hit = stamps.get(key);
  if (hit !== undefined && now - hit.at < STAMP_CACHE_MS) return hit.value;
  let value: string | undefined;
  try {
    const answer = (await runOn(d, machine, stampProgram(await shellOn(d, machine), root))).trim();
    value = STAMP.test(answer) ? answer : undefined;
  } catch {
    value = undefined;
  }
  stamps.set(key, { at: now, value });
  return value;
}
