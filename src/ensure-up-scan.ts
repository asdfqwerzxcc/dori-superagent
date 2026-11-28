import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pluginRunEntry } from "./plugins/plugin.ts";
import { processStartTimeMs } from "./process-liveness.ts";
import { spawnExec, type Exec } from "./runtime/exec.ts";

export type ScannedEnsureUp = { readonly pid: number; readonly startedAt: number | null };

export type EnsureUpScanOptions = {
  /** Defaults to `DORI_HOME` or `~/.dori`, the same home the CLI uses. */
  readonly home?: string;
  /** Defaults to this checkout's `run.ts`. */
  readonly entry?: string;
  readonly exec?: Exec;
  readonly platform?: NodeJS.Platform;
  readonly started?: (pid: number) => number | null;
};

const parsePs = (text: string): { pid: number; command: string }[] =>
  text.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    return m === null ? [] : [{ pid: Number(m[1]), command: m[2] ?? "" }];
  });

/** Splits a Windows command line on whitespace outside double quotes; Node quotes each argument that needs it. */
export function parseWindowsArgv(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of command) {
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (current !== "") out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current !== "") out.push(current);
  return out;
}

const isBun = (exe: string): boolean => /(^|[\\/])bun(\.exe)?$/i.test(exe);

/** The real path where the filesystem answers, the resolved path otherwise; separators normalized, no trailing one. */
const canonicalPath = (path: string, platform: NodeJS.Platform): string => {
  let abs = resolve(path);
  try {
    abs = realpathSync.native(abs);
  } catch {
    try {
      abs = join(realpathSync.native(dirname(abs)), basename(abs));
    } catch {}
  }
  const slashed = abs.replaceAll("\\", "/").replace(/^\/\/\?\//, "");
  const trimmed = slashed.length > 1 ? slashed.replace(/\/+$/, "") : slashed;
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
};

/** Exact path equality, never a substring: `/home/u/.dori2` is not `/home/u/.dori`. */
export const samePath = (a: string, b: string, platform: NodeJS.Platform = process.platform): boolean =>
  canonicalPath(a, platform) === canonicalPath(b, platform);

/** True when `path` is `dir` itself or a separator-boundary descendant of it, after canonicalization. */
export const pathWithin = (path: string, dir: string, platform: NodeJS.Platform = process.platform): boolean => {
  const p = canonicalPath(path, platform);
  const d = canonicalPath(dir, platform);
  return p === d || p.startsWith(`${d}/`);
};

/**
 * The supervisor spawns exactly `[bun, <entry>, ensure-up]`. Requiring the same three argv tokens, in the same
 * positions, keeps a process that merely mentions the entry or the name in another argument out of the candidate list.
 */
export const isEnsureUpCommand = (tokens: readonly string[], entry: string): boolean =>
  tokens.length === 3 && isBun(tokens[0] ?? "") && tokens[1] === entry && tokens[2] === "ensure-up";

const scanWindows = async (
  exec: Exec,
  entry: string,
  home: string,
  started: (pid: number) => number | null,
  platform: NodeJS.Platform,
) => {
  // Win32_Process exposes no environment, so the entry path is the only home evidence: a loop whose entry is inside
  // this home belongs to it. A shared checkout outside every home is not attributable and is left alone rather than
  // risking a kill in another home.
  if (!pathWithin(entry, home, platform)) return [];
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='bun.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
  const list = await exec("powershell", ["-NoProfile", "-Command", script]);
  if (list.code !== 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(list.stdout) as unknown;
  } catch {
    return [];
  }
  const rows = (Array.isArray(parsed) ? parsed : [parsed]) as { ProcessId?: unknown; CommandLine?: unknown }[];
  const found: ScannedEnsureUp[] = [];
  for (const row of rows) {
    const pid = Number(row.ProcessId);
    const command = typeof row.CommandLine === "string" ? row.CommandLine : "";
    if (!Number.isInteger(pid) || pid <= 0 || command === "") continue;
    if (pid === process.pid || pid === process.ppid) continue;
    if (!isEnsureUpCommand(parseWindowsArgv(command), entry)) continue;
    found.push({ pid, startedAt: started(pid) });
  }
  return found;
};

/**
 * Finds a live `run.ts ensure-up` child that no record names: the pre-upgrade idle duplicate. Windows reads the
 * Win32_Process command line (the environment is not exposed there) and requires the entry to be inside this home;
 * POSIX reads `ps` and requires the process environment to carry exactly this home. The exact entry path identifies
 * the checkout, so a process that only mentions the entry in another argument is never a candidate.
 */
export async function scanEnsureUpProcesses(opts: EnsureUpScanOptions = {}): Promise<ScannedEnsureUp[]> {
  const home = opts.home ?? process.env["DORI_HOME"] ?? join(homedir(), ".dori");
  const entry = opts.entry ?? pluginRunEntry();
  const exec = opts.exec ?? spawnExec;
  const started = opts.started ?? processStartTimeMs;
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return scanWindows(exec, entry, home, started, platform);
  // `-ww` keeps a long command line whole; without it ps truncates the entry or the trailing ensure-up name.
  const list = await exec("ps", ["-ww", "-A", "-o", "pid=,command="]);
  if (list.code !== 0) return [];
  const found: ScannedEnsureUp[] = [];
  for (const row of parsePs(list.stdout)) {
    if (row.pid === process.pid || row.pid === process.ppid) continue;
    if (!isEnsureUpCommand(row.command.trim().split(/\s+/), entry)) continue;
    const env = await exec("ps", ["eww", "-p", String(row.pid)]);
    if (env.code !== 0) continue;
    // The environment assignment is the last DORI_HOME token `ps eww` prints; its value is a path, so it is compared
    // canonically and exactly, and `/home/u/.dori2` can never satisfy a scan for `/home/u/.dori`.
    const homes = [...env.stdout.matchAll(/(?:^|\s)DORI_HOME=(\S+)/g)].map((m) => m[1] ?? "");
    const envHome = homes.at(-1);
    if (envHome === undefined || !samePath(envHome, home, platform)) continue;
    found.push({ pid: row.pid, startedAt: started(row.pid) });
  }
  return found;
}
