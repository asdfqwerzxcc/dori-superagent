// Files on an hc machine, read from the hub: one `hc exec` per call, the answer base64 both ways so a path with
// spaces, a Windows console code page or a POSIX shell cannot mangle it. The checkout stamp is cached for a minute:
// duty asks every pass, and a walk of a lane's tree on every tick would cost more than the evidence is worth.

import { failureDetail } from "./delivery.ts";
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
const program = (shell: RemoteShell, script: string, ...args: string[]): readonly string[] =>
  shell === "powershell"
    ? ["powershell", "-NoProfile", "-Command", script]
    : args.length === 0
      ? ["sh", "-c", script]
      : ["sh", "-c", script, "_", ...args];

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
 * The text of `path` on `machine`, or undefined when that machine has no such file. `staged`, when given, is a leftover
 * copy of the same file from an interrupted removal: it is moved back into place first, so this read sees it. An
 * unreadable file (permissions) also answers undefined: the print fails, and the empty answer is no report.
 */
export async function readRemoteFile(
  d: Deps,
  machine: string,
  path: string,
  staged?: string,
): Promise<string | undefined> {
  const shell = await shellOn(d, machine);
  const script =
    shell === "powershell"
      ? `$p=${quoteFor(path, shell)}; $c=${quoteFor(staged ?? "", shell)}; if (-not (Test-Path -LiteralPath $p) -and $c -and (Test-Path -LiteralPath $c)) { Move-Item -LiteralPath $c -Destination $p -Force -ErrorAction SilentlyContinue }; if (Test-Path -LiteralPath $p -PathType Leaf) { [Console]::Out.Write([Convert]::ToBase64String([IO.File]::ReadAllBytes($p))) } else { [Console]::Out.Write(${quoteFor(NO_FILE, shell)}) }`
      : `p=$1; c=$2; if [ -n "$c" ] && [ ! -e "$p" ] && [ -e "$c" ]; then mv -f -- "$c" "$p" 2>/dev/null; fi; if [ -f "$p" ]; then base64 < "$p" | tr -d '\\r\\n'; else printf %s ${NO_FILE}; fi`;
  const answer = (await runOn(d, machine, program(shell, script, path, staged ?? ""))).trim();
  if (answer === "" || answer === NO_FILE) return undefined;
  return Buffer.from(answer, "base64").toString("utf8");
}

/** What one digest-checked removal found. A kept file is never deleted; the caller logs its `why` in one line. */
export type Removal =
  | { readonly kind: "removed" }
  | { readonly kind: "absent" }
  | { readonly kind: "changed" }
  | { readonly kind: "kept"; readonly why: string };

/** Deletes `path` and a staged copy at close; the lane's terminal has ended, so nothing can write them again. */
export async function deleteRemoteReportFiles(d: Deps, machine: string, path: string): Promise<boolean> {
  const shell = await shellOn(d, machine);
  const staged = `${path}.consumed`;
  const script =
    shell === "powershell"
      ? `$p=${quoteFor(path, shell)}; $c=${quoteFor(staged, shell)}; Remove-Item -LiteralPath $p,$c -Force -ErrorAction SilentlyContinue; if ((Test-Path -LiteralPath $p) -or (Test-Path -LiteralPath $c)) { [Console]::Out.Write('STILL') } else { [Console]::Out.Write('GONE') }`
      : `p=$1; c=$2; rm -f -- "$p" "$c" 2>/dev/null; if [ -e "$p" ] || [ -e "$c" ]; then printf %s STILL; else printf %s GONE; fi`;
  return (await runOn(d, machine, program(shell, script, path, staged))).trim() === "GONE";
}

/**
 * Deletes the version of `path` the hub recorded, by renaming it aside first: the lane's next write lands on a fresh
 * file no delete can reach. One remote call restores a leftover copy, renames `path` to `<path>.consumed`, hashes the
 * consumed file and deletes only on a digest match. A rewritten file is kept (restored, or left staged when a fresh
 * report exists); a missing hash tool or any remote error deletes nothing.
 */
export async function removeRemoteFile(d: Deps, machine: string, path: string, digest: string): Promise<Removal> {
  const shell = await shellOn(d, machine);
  const staged = `${path}.consumed`;
  const script =
    shell === "powershell"
      ? `$p=${quoteFor(path, shell)}; $c=${quoteFor(staged, shell)}; $d=${quoteFor(digest, shell)}; if (-not (Test-Path -LiteralPath $p) -and (Test-Path -LiteralPath $c)) { Move-Item -LiteralPath $c -Destination $p -Force -ErrorAction SilentlyContinue }; if (-not (Test-Path -LiteralPath $p)) { [Console]::Out.Write('ABSENT'); exit 0 }; Move-Item -LiteralPath $p -Destination $c -Force -ErrorAction SilentlyContinue; if (Test-Path -LiteralPath $p) { [Console]::Out.Write('ERROR'); exit 0 }; $h=$null; try { $h=(Get-FileHash -LiteralPath $c -Algorithm SHA256).Hash.ToLower() } catch { $h=$null }; if (-not $h) { if (-not (Test-Path -LiteralPath $p)) { Move-Item -LiteralPath $c -Destination $p -Force -ErrorAction SilentlyContinue }; [Console]::Out.Write('NOHASH'); exit 0 }; if ($h.StartsWith($d)) { Remove-Item -LiteralPath $c -Force -ErrorAction SilentlyContinue; [Console]::Out.Write('DELETED') } elseif (-not (Test-Path -LiteralPath $p)) { Move-Item -LiteralPath $c -Destination $p -Force -ErrorAction SilentlyContinue; [Console]::Out.Write('RESTORED') } else { [Console]::Out.Write('STRANDED') }`
      : `p=$1; c=$2; d=$3; if [ ! -e "$p" ] && [ -e "$c" ]; then mv -f -- "$c" "$p" 2>/dev/null; fi; if [ ! -e "$p" ]; then printf %s ABSENT; exit 0; fi; if ! mv -f -- "$p" "$c" 2>/dev/null; then printf %s ERROR; exit 0; fi; h=$(sha256sum -- "$c" 2>/dev/null); if [ -z "$h" ]; then h=$(shasum -a 256 -- "$c" 2>/dev/null); fi; if [ -z "$h" ]; then if [ ! -e "$p" ]; then mv -f -- "$c" "$p" 2>/dev/null; fi; printf %s NOHASH; exit 0; fi; set -- $h; case "$1" in "$d"*) rm -f -- "$c" 2>/dev/null; printf %s DELETED ;; *) if [ ! -e "$p" ]; then mv -f -- "$c" "$p" 2>/dev/null; printf %s RESTORED; else printf %s STRANDED; fi ;; esac`;
  let answer: string;
  try {
    answer = (await runOn(d, machine, program(shell, script, path, staged, digest))).trim();
  } catch (e) {
    return { kind: "kept", why: failureDetail(e) };
  }
  if (answer === "DELETED") return { kind: "removed" };
  if (answer === "ABSENT") return { kind: "absent" };
  if (answer === "RESTORED" || answer === "STRANDED") return { kind: "changed" };
  if (answer === "NOHASH") return { kind: "kept", why: "no sha256 tool on the machine (sha256sum or shasum)" };
  if (answer === "ERROR") return { kind: "kept", why: "could not rename the report file aside" };
  return { kind: "kept", why: answer === "" ? "no answer from the machine" : `unexpected answer ${answer}` };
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
