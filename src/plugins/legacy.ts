import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pidAlive, processStartTimeMs, terminateProcess } from "../process-liveness.ts";
import { START_SLACK_MS, readPluginLock } from "./plugin.ts";
import { legacyPluginNames } from "./registry.ts";
import { readPluginRecord, readPluginTick } from "./state.ts";

// A merged unit inherits the old plugin names' processes: an old gateway-catchup/silence-check holder or contender can
// survive a supervisor restart, keep its own lock and sweep/alert beside the merged unit. The cleanup runs at
// supervisor start and in dori up/restart, and only kills a pid whose OS start time matches the record.

export type LegacyCleanupDeps = {
  readonly alive?: (pid: number) => boolean;
  readonly started?: (pid: number) => number | null;
  readonly kill?: (pid: number) => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
};

export type LegacyCleanup = {
  readonly lines: readonly string[];
  readonly killed: readonly number[];
  readonly unverified: readonly number[];
  readonly found: boolean;
};

const legacyNames = (): readonly string[] => legacyPluginNames("discord-supervision");

const pathsOf = (home: string, name: string): string[] => {
  const dir = join(home, "state", "plugins");
  return [
    join(dir, `${name}.json`),
    join(dir, `${name}.tick`),
    join(dir, `${name}.lock`),
    join(dir, `${name}.lock.d`),
    join(dir, `${name}.contenders`),
  ];
};

type Owned = { readonly pid: number; readonly startedAt: number | null };

const numberOrNull = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const ownerOf = (home: string, name: string): Owned | null => {
  try {
    const raw = JSON.parse(readFileSync(join(home, "state", "plugins", `${name}.lock.d`, "owner.json"), "utf8")) as {
      pid?: unknown;
      startedAt?: unknown;
    };
    return { pid: Number(raw.pid), startedAt: numberOrNull(raw.startedAt) };
  } catch {
    return null;
  }
};

const contendersOf = (home: string, name: string): Owned[] => {
  const dir = join(home, "state", "plugins", `${name}.contenders`);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Owned[] = [];
  for (const entry of entries) {
    if (!/^\d+\.json$/.test(entry)) continue;
    try {
      const raw = JSON.parse(readFileSync(join(dir, entry), "utf8")) as { pid?: unknown; at?: unknown };
      out.push({ pid: Number(raw.pid), startedAt: numberOrNull(raw.at) });
    } catch {}
  }
  return out;
};

/** Every pid the old unit's files name, with the best start time any of them proves (conflicting starts are doubt). */
const candidatesOf = (home: string, name: string): Map<number, Owned> => {
  const candidates = new Map<number, Owned>();
  const put = (owned: Owned | null): void => {
    if (owned === null || !Number.isInteger(owned.pid) || owned.pid <= 0) return;
    const previous = candidates.get(owned.pid);
    if (previous === undefined) {
      candidates.set(owned.pid, owned);
      return;
    }
    const startedAt =
      previous.startedAt === null
        ? owned.startedAt
        : owned.startedAt === null
          ? previous.startedAt
          : previous.startedAt === owned.startedAt
            ? previous.startedAt
            : null;
    candidates.set(owned.pid, { pid: owned.pid, startedAt });
  };
  const record = readPluginRecord(home, name);
  if (record !== undefined) put({ pid: record.pid, startedAt: numberOrNull(record.startedAt) });
  const tick = readPluginTick(home, name);
  if (tick !== undefined) put({ pid: tick.pid, startedAt: null });
  const lock = readPluginLock(home, name);
  if (lock !== undefined) put({ pid: lock.pid, startedAt: lock.startedAt });
  put(ownerOf(home, name));
  for (const contender of contendersOf(home, name)) put(contender);
  return candidates;
};

/**
 * Stops the old merged-away plugin processes and removes their files. A live pid is ended only when its OS start time
 * matches a recorded one; an unreadable or absent start is doubt, so that pid and its files stay and are reported.
 */
export async function cleanupLegacyPlugins(home: string, deps: LegacyCleanupDeps = {}): Promise<LegacyCleanup> {
  const alive = deps.alive ?? pidAlive;
  const started = deps.started ?? processStartTimeMs;
  const kill = deps.kill ?? terminateProcess;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const killed: number[] = [];
  const unverified: number[] = [];
  const lines: string[] = [];
  let found = false;
  for (const name of legacyNames()) {
    const paths = pathsOf(home, name);
    const present = paths.some((path) => existsSync(path));
    if (!present) continue;
    found = true;
    const nameKilled: number[] = [];
    const unsettled: number[] = [];
    for (const candidate of candidatesOf(home, name).values()) {
      if (candidate.pid === process.pid || !alive(candidate.pid)) continue;
      const actual = started(candidate.pid);
      if (candidate.startedAt === null || actual === null) {
        unsettled.push(candidate.pid);
        continue;
      }
      if (Math.abs(actual - candidate.startedAt) > START_SLACK_MS) continue;
      if (kill(candidate.pid)) nameKilled.push(candidate.pid);
      else unsettled.push(candidate.pid);
    }
    for (let i = 0; i < 20 && nameKilled.some((pid) => alive(pid)); i++) await sleep(250);
    for (const pid of [...nameKilled]) {
      if (!alive(pid)) continue;
      nameKilled.splice(nameKilled.indexOf(pid), 1);
      unsettled.push(pid);
    }
    killed.push(...nameKilled);
    let removed = unsettled.length === 0;
    if (removed)
      for (const path of paths) {
        try {
          rmSync(path, { recursive: true, force: true });
        } catch {
          removed = false;
        }
      }
    unverified.push(...unsettled);
    lines.push(
      `LEGACY_PLUGIN ${name} killed=${nameKilled.join(",") || "none"} unverified=${unsettled.join(",") || "none"} removed=${removed ? 1 : 0}`,
    );
  }
  return {
    lines,
    killed,
    unverified,
    found,
  };
}

/** The supervisor-start call: run the cleanup and print its lines through the supervisor log. */
export async function startLegacyCleanup(
  home: string,
  log: (line: string) => void,
  cleanup: (home: string) => Promise<LegacyCleanup> = cleanupLegacyPlugins,
): Promise<LegacyCleanup> {
  const result = await cleanup(home);
  for (const line of result.lines) log(line);
  return result;
}
