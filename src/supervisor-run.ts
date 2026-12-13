import { spawn } from "node:child_process";
import { join } from "node:path";
import { PLUGINS } from "./plugins/registry.ts";
import { readPluginRecord } from "./plugins/state.ts";
import { acquirePidLock } from "./pid-lock.ts";
import { pidAlive, processStartTimeMs, startedNear, terminateProcess } from "./process-liveness.ts";
import {
  ageMs,
  ensureUpRecord,
  entryFor,
  freshSince,
  heartbeatPath,
  STALE_MS,
  SUPERVISORS,
  supervisorHealth,
  supervisorRecord,
  type SupervisorHealth,
  type SupervisorName,
} from "./supervisors.ts";

/** Spawns a detached supervisor or plugin child that outlives this call; undefined when it could not start. */
export function spawnDetached(entry: string, cwd: string, args: readonly string[] = []): number | undefined {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  return child.pid;
}

/** Ends one recorded pid through kernel32.TerminateProcess on Windows, SIGTERM on POSIX (no taskkill console child). */
export async function killTree(pid: number): Promise<void> {
  terminateProcess(pid);
}

/** A recorded child and the moment it started, so a reused pid is not mistaken for the record. */
export type RecordedChild = { readonly pid: number; readonly at: number };

/** Every pid the records claim as a child: supervisor units, plugin children and the ensure-up loop. */
export function recordedChildren(home: string): RecordedChild[] {
  const out = new Map<number, number>();
  for (const unit of supervisorRecord(home, "supervisor")?.units ?? []) out.set(unit.pid, unit.startedAt ?? unit.at);
  for (const plugin of PLUGINS) {
    const record = readPluginRecord(home, plugin.name);
    if (record !== undefined) out.set(record.pid, record.startedAt);
  }
  const ensureUp = ensureUpRecord(home);
  if (ensureUp !== undefined) out.set(ensureUp.pid, ensureUp.startedAt);
  return [...out].map(([pid, at]) => ({ pid, at }));
}

/** Alive and still the process the record named; an unreadable start time is doubt and stays alive (the lock). */
export type RecordedAliveDeps = {
  readonly alive?: (pid: number) => boolean;
  readonly started?: (pid: number) => number | null;
};

export function recordedAlive(child: RecordedChild, deps: RecordedAliveDeps = {}): boolean {
  if (child.pid === process.pid || !(deps.alive ?? pidAlive)(child.pid)) return false;
  const started = (deps.started ?? processStartTimeMs)(child.pid);
  return started === null || Math.abs(started - child.at) <= 10_000;
}

/** A live record whose start time matches within 2s; an unreadable start is doubt (alive), a mismatch is reused. */
export function strictRecordedAlive(child: RecordedChild, deps: RecordedAliveDeps = {}): boolean {
  if (child.pid === process.pid || !(deps.alive ?? pidAlive)(child.pid)) return false;
  const started = (deps.started ?? processStartTimeMs)(child.pid);
  return started === null || Math.abs(started - child.at) <= 2_000;
}

/** What a kill may do with a record: only `mine` is killable; `unknown` is left alive and reported. */
export type RecordedIdentity = "mine" | "other" | "unknown";

/**
 * The kill path needs proof, unlike the lock: a readable start time inside the recorded window is `mine`; an unreadable
 * start is `unknown` (leave it alive and report it); a dead pid, this process, or a different start time is `other`.
 */
export function recordedIdentity(child: RecordedChild, deps: RecordedAliveDeps = {}): RecordedIdentity {
  if (child.pid === process.pid || !(deps.alive ?? pidAlive)(child.pid)) return "other";
  const started = (deps.started ?? processStartTimeMs)(child.pid);
  if (started === null) return "unknown";
  return Math.abs(started - child.at) <= 2_000 ? "mine" : "other";
}

export type KillTreeOptions = {
  readonly alive?: (child: RecordedChild) => boolean;
  readonly started?: (pid: number) => number | null;
  readonly kill?: (pid: number) => boolean;
};

/**
 * Kills the supervisor and every child its records name. The record is the only source: each pid is re-proven `mine` in
 * the moment before the kill, so a reused pid is `other` and an unreadable start time is `unknown`; both are left alone.
 */
export async function killSupervisorTree(home: string, deps: KillTreeOptions = {}): Promise<number[]> {
  const killable =
    deps.alive ??
    ((child: RecordedChild) =>
      recordedIdentity(child, deps.started === undefined ? {} : { started: deps.started }) === "mine");
  const kill = deps.kill ?? terminateProcess;
  const candidates = new Map<number, number>();
  const record = supervisorRecord(home, "supervisor");
  if (record !== undefined) candidates.set(record.pid, record.startedAt);
  for (const child of recordedChildren(home)) if (!candidates.has(child.pid)) candidates.set(child.pid, child.at);
  const killed: number[] = [];
  for (const [pid, at] of candidates) {
    if (pid === process.pid || !killable({ pid, at })) continue;
    kill(pid);
    killed.push(pid);
  }
  return killed;
}

/**
 * Claims the one supervisor slot for a home. A lock held by a live pid, or a recorded supervisor whose start time
 * matches and whose beat is fresh, refuses (`already_running`); a dead record's children are terminated first so the
 * new supervisor cannot inherit orphans. Returns undefined when the slot is this process's.
 */
export function claimSupervisor(home: string, state: string): string | undefined {
  if (!acquirePidLock(join(state, "supervisor.lock"))) return "already_running lock=1";
  const previous = supervisorRecord(home, "supervisor");
  if (previous !== undefined && previous.pid !== process.pid && startedNear(previous.pid, previous.startedAt)) {
    const fresh = (ageMs(heartbeatPath(home, "supervisor")) ?? Infinity) <= STALE_MS;
    if (fresh) return `already_running pids=${previous.pid}`;
    terminateProcess(previous.pid);
  }
  for (const child of recordedChildren(home)) if (recordedIdentity(child) === "mine") terminateProcess(child.pid);
  return undefined;
}

/** True once each file was written at or after `since` (one second of slack for coarse filesystem timestamps). */
export async function waitFresh(
  paths: readonly string[],
  since: number,
  opts: { timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = now() + (opts.timeoutMs ?? 120_000);
  const fresh = (): boolean => paths.every((path) => freshSince(path, since));
  while (now() < deadline) {
    if (fresh()) return true;
    await sleep(250);
  }
  return fresh();
}

export type EnsureSupervisorsOptions = {
  readonly spawn?: typeof spawnDetached;
  readonly alive?: (pid: number) => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
};

/** Starts the supervisors whose record is absent or dead; a live recorded one is left alone (no process scan). */
export async function ensureSupervisors(
  home: string,
  waitMs = 30_000,
  deps: EnsureSupervisorsOptions = {},
): Promise<SupervisorHealth[]> {
  const spawnOne = deps.spawn ?? spawnDetached;
  const alive = deps.alive ?? pidAlive;
  const started = Date.now();
  const spawned: SupervisorName[] = [];
  for (const name of SUPERVISORS) {
    const record = supervisorRecord(home, name);
    if (record !== undefined && alive(record.pid)) continue;
    if (spawnOne(entryFor(home, name), home) !== undefined) spawned.push(name);
  }
  if (spawned.length > 0)
    await waitFresh(
      spawned.map((name) => heartbeatPath(home, name)),
      started,
      {
        timeoutMs: waitMs,
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
        ...(deps.now === undefined ? {} : { now: deps.now }),
      },
    );
  return supervisorHealth(home, deps.now?.() ?? Date.now(), alive);
}
