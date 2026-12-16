import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureUpCwd } from "../lead-session.ts";
import { readJson } from "../json-file.ts";
import { settleProbe } from "../lead-revive.ts";
import { leadRestartBusy } from "../lead-restart-busy.ts";
import { leadStarting, clearLeadStarting } from "../lead-starting.ts";
import { acquirePluginLock, releaseLockIfOwner } from "../plugins/lock.ts";
import { pluginPath } from "../plugins/plugin.ts";
import { refFromText } from "../refs.ts";
import { spawnExec, type Exec } from "../runtime/exec.ts";
import { HcRuntime } from "../runtime/hc/index.ts";
import { HerdrRuntime } from "../runtime/herdr/index.ts";
import type { PaneLiveness, PaneTree } from "../runtime/pane-liveness.ts";
import type { AgentStatus, SessionRef } from "../runtime/types.ts";
import { ENSURE_UP_HEARTBEAT, ENSURE_UP_OFF, stateDir, writeEnsureUpRecord } from "../supervisors.ts";
import { processStartTimeMs } from "../process-liveness.ts";

/** True when state/ensure-up.off exists; the loop idles and the ensure-up plugin reports `off`. */
export const ensureUpStopped = (home: string): boolean => existsSync(join(stateDir(home), ENSURE_UP_OFF));

/** The lead role roles.json registers, or undefined when no `dori up` has run in this home. */
export function leadRef(home: string): SessionRef | undefined {
  const raw = readJson<Partial<Record<string, string>>>(join(home, "roles.json")) ?? {};
  const text = raw["lead"];
  return text === undefined || text === "" ? undefined : refFromText(text);
}

/**
 * One read of the registered lead: its status word and the process-tree verdict behind it (D2). A thrown
 * probe is the caller's doubt, never evidence that the lead is down. `tree` is the snapshot the probe reads; tests pass
 * their own.
 */
export type LeadProbe = { readonly status: AgentStatus | "absent"; readonly liveness?: PaneLiveness };

/**
 * The lead's own runtime answers for its pane, so a stale role from before a reboot is `gone`; `absent` when no role is
 * registered.
 */
export async function leadStatus(
  home: string,
  exec: Exec = spawnExec,
  tree?: PaneTree,
  session: string | undefined = process.env["DORI_HERDR_SESSION"],
  sleep?: (ms: number) => Promise<void>,
): Promise<LeadProbe> {
  const ref = leadRef(home);
  if (ref === undefined) return { status: "absent" };
  const rt =
    ref.runtime === "hc"
      ? new HcRuntime(exec, tree === undefined ? {} : { tree })
      : new HerdrRuntime(exec, session, tree === undefined ? {} : { tree });
  const probe = await settleProbe(() => rt.probe(ref), sleep);
  return { status: probe.status, ...(probe.liveness === undefined ? {} : { liveness: probe.liveness }) };
}

export type EnsureUpOptions = {
  readonly home?: string;
  readonly once?: boolean;
  readonly exec?: Exec;
  /** The process snapshot the lead probe reads to prove a TUI has exited (D2); production takes the OS snapshot. */
  readonly tree?: PaneTree;
  readonly up?: () => Promise<{ readonly code: number; readonly detail: string }>;
  readonly log?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly startedAt?: number;
  /** Called on every check with the state it found; the caller dedupes so a repeated state is logged once. */
  readonly report?: (state: EnsureUpState, line: string) => void;
};

export type EnsureUpState = "alive" | "off" | "down" | "unknown";

const DEFAULT_INTERVAL_MS = 20_000;

const legacyLockPath = (home: string): string => join(stateDir(home), "ensure-up.lock");

/**
 * The pid-only record older releases read, mirrored for compatibility only. Current code never reads it to admit a
 * loop: `state/plugins/ensure-up.lock.d/` is the only gate, so a dead holder's pid reused by a live process cannot
 * block the plugin child and leave the home with no ensure-up beat.
 */
export function writeEnsureUpLockMirror(home: string): void {
  const path = legacyLockPath(home);
  const tmp = `${path}.${process.pid}.tmp`;
  const osStart = processStartTimeMs(process.pid);
  try {
    writeFileSync(
      tmp,
      JSON.stringify({ pid: process.pid, at: Date.now(), ...(osStart === null ? {} : { startedAt: osStart }) }),
    );
    renameSync(tmp, path);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
  }
}

/** Removes the legacy mirror only while it still names this process; a takeover's file is left alone. */
export function releaseEnsureUpLockIfOwner(home: string): void {
  try {
    const held = JSON.parse(readFileSync(legacyLockPath(home), "utf8")) as { pid?: unknown };
    if (Number(held.pid) === process.pid) rmSync(legacyLockPath(home), { force: true });
  } catch {}
}

const mirrorHomes = new Set<string>();

function releaseMirrorOnExit(home: string): void {
  if (mirrorHomes.has(home)) return;
  mirrorHomes.add(home);
  if (mirrorHomes.size === 1) {
    process.once("exit", () => {
      for (const h of mirrorHomes) releaseEnsureUpLockIfOwner(h);
    });
  }
}

async function defaultUp(home: string): Promise<{ code: number; detail: string }> {
  const cli = join(import.meta.dir, "..", "cli.ts");
  const cwd = ensureUpCwd(home);
  const r = await spawnExec(process.execPath, [cli, "up", "--cwd", cwd], {});
  const line = (
    r.stdout
      .trim()
      .split("\n")
      .find((l) => l.startsWith("UP ")) ??
    r.stderr.trim().split("\n")[0] ??
    ""
  ).slice(0, 220);
  return { code: r.code, detail: line };
}

const defaultLog = (line: string) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);

function beat(home: string, startedAt: number): void {
  try {
    writeFileSync(join(stateDir(home), ENSURE_UP_HEARTBEAT), new Date().toISOString());
  } catch {}
  // The record's identity is the OS start, so the dedupe's 2 s check compares two OS clocks, not a wall-clock start.
  const osStart = processStartTimeMs(process.pid) ?? startedAt;
  writeEnsureUpRecord(home, { pid: process.pid, startedAt: osStart, at: Date.now() });
}

const beatTimers = new Map<string, () => void>();

/** Stops the periodic beat a tick started, keeping the legacy mirror lock the child still owns. */
export function stopEnsureUpBeat(home: string): void {
  beatTimers.get(home)?.();
  beatTimers.delete(home);
}

/** Keeps the ensure-up heartbeat fresh while a `dori up` raise runs longer than the 90 s stale window. */
export function startEnsureUpBeat(home: string, startedAt: number): () => void {
  mkdirSync(stateDir(home), { recursive: true });
  beat(home, startedAt);
  writeEnsureUpLockMirror(home);
  releaseMirrorOnExit(home);
  const timer = setInterval(() => beat(home, startedAt), DEFAULT_INTERVAL_MS);
  timer.unref();
  beatTimers.set(home, () => clearInterval(timer));
  return () => {
    clearInterval(timer);
    releaseEnsureUpLockIfOwner(home);
  };
}

/** One beat and one decision; no lock and no sleep, so both the loop and the plugin tick call exactly this. */
export async function ensureUpCheck(opts: EnsureUpOptions = {}): Promise<EnsureUpState> {
  const home = opts.home ?? process.env["DORI_HOME"] ?? join(homedir(), ".dori");
  const exec = opts.exec ?? spawnExec;
  const log = opts.log ?? defaultLog;
  const up = opts.up ?? (() => defaultUp(home));
  mkdirSync(stateDir(home), { recursive: true });
  beat(home, opts.startedAt ?? Date.now());
  if (ensureUpStopped(home)) {
    opts.report?.("off", `ENSURE_UP off (${ENSURE_UP_OFF})`);
    return "off";
  }
  if (leadRestartBusy(home)) {
    opts.report?.("alive", "ENSURE_UP lead restart in progress");
    return "alive";
  }
  try {
    const lead = await leadStatus(home, exec, opts.tree, undefined, opts.sleep);
    // A lead is alive only when its pane's own tree proves a live process in it. No agent (a shell, or a TUI herdr still
    // calls `working`) and an unreadable snapshot (doubt) are both down: the start marker covers a slow registration.
    const unproven = lead.status === "shell" || lead.liveness === "doubt";
    if (unproven) {
      const start = leadStarting(home);
      if (start.starting) {
        opts.report?.("alive", `ENSURE_UP lead starting attempts=${start.attempts}`);
        return "alive";
      }
    } else if (lead.status !== "gone" && lead.status !== "absent") {
      clearLeadStarting(home);
      opts.report?.("alive", "ENSURE_UP alive");
      return "alive";
    }
    const why =
      lead.status === "absent"
        ? "no lead role"
        : lead.status === "gone"
          ? "lead pane is gone"
          : lead.liveness === "doubt"
            ? "lead pane's process tree is unreadable"
            : "lead pane has no agent (shell or exited TUI)";
    opts.report?.("down", `ENSURE_UP ${why}; running dori up`);
    const r = await up();
    log(`DORI_UP exit=${r.code} ${r.detail}`);
    return "down";
  } catch (e) {
    log(`DORI_ENSURE_WARN ${String(e).slice(0, 220)}`);
    return "unknown";
  }
}

/** The self-healing loop kept for `~/.dori/bin/dori-ensure-up.ts`; the supervisor runs the plugin child instead. */
export async function runEnsureUp(opts: EnsureUpOptions = {}): Promise<number> {
  const home = opts.home ?? process.env["DORI_HOME"] ?? join(homedir(), ".dori");
  const log = opts.log ?? defaultLog;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  // The plugin lock directory is the one gate, shared with the plugin child and the pane-mode path. The legacy
  // `state/ensure-up.lock` is only the mirror `startEnsureUpBeat` writes for older releases.
  const lock = pluginPath(home, "ensure-up", "lock");
  if (!acquirePluginLock(lock)) {
    log("ENSURE_UP already running in another child");
    return 0;
  }
  const startedAt = Date.now();
  const stopBeat = startEnsureUpBeat(home, startedAt);
  let last: EnsureUpState | "" = "";
  const report = (state: EnsureUpState, line: string): void => {
    if (state === last) return;
    last = state;
    log(line);
  };
  for (;;) {
    await ensureUpCheck({ ...opts, home, startedAt, log, report });
    if (opts.once) break;
    await sleep(DEFAULT_INTERVAL_MS);
  }
  stopBeat();
  releaseLockIfOwner(lock);
  return 0;
}

if (import.meta.main) process.exit(await runEnsureUp({ once: process.argv.includes("--once") }));
