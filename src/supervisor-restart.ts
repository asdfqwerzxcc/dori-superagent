import { join } from "node:path";
import { cleanupLegacyPlugins, type LegacyCleanup } from "./plugins/legacy.ts";
import { enabledPluginNames, isPluginEnabled, pluginHealth } from "./plugins/state.ts";
import { ensureUpPlugin } from "./plugins/ensure-up.ts";
import { pidAlive } from "./process-liveness.ts";
import { ensureSupervisors, killSupervisorTree, strictRecordedAlive, waitFresh } from "./supervisor-run.ts";
import {
  dedupeEnsureUp,
  dedupeLine,
  mergeEnsureUpDedupe,
  waitEnsureUp,
  waitSupervisorUnit,
  type EnsureUpDedupe,
} from "./supervise-home.ts";
import {
  ageMs,
  CORE_UNITS,
  ensureUpOff,
  formatEnsureUp,
  formatSupervised,
  freshSince,
  heartbeatPath,
  stateDir,
  supervisorHealth,
  WS_HEARTBEAT,
  type EnsureUpHealth,
  type SupervisorHealth,
} from "./supervisors.ts";
import { formatUnitPlacement, printable } from "./unit-placement.ts";

export type RestartResult = {
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly killed: readonly number[];
  readonly dupes: EnsureUpDedupe;
  readonly health: readonly SupervisorHealth[];
  /** The units this home runs (core plus enabled plugins), so the caller can name every headless one. */
  readonly expected: readonly string[];
  readonly ensureUp: EnsureUpHealth;
  readonly wsHeartbeatAgeMs?: number;
  readonly off: boolean;
  readonly retried: boolean;
  readonly missing: readonly string[];
  /** `LEGACY_PLUGIN` lines from stopping the pre-merge Discord plugin processes. */
  readonly legacy?: readonly string[];
};

/**
 * What `dori restart` prints, in order: each supervisor's line, the unit placement line, ensure-up, every missing piece,
 * then the verdict. Exported so the printed line itself is tested, not only the pieces it is built from.
 */
export function restartLines(r: RestartResult, units: "panes" | "headless"): string[] {
  const ws = r.wsHeartbeatAgeMs === undefined ? "missing" : `${Math.round(r.wsHeartbeatAgeMs / 1000)}s`;
  const retried = r.retried ? " retried=1" : "";
  const verdict = `${r.ok ? "RESTARTED" : "RESTART INCOMPLETE"} killed=${r.killed.length} ms=${r.elapsedMs} ws=${ws}${retried} units=${units}`;
  const deduped = dedupeLine(r.dupes);
  return [
    ...formatSupervised(r.health),
    formatUnitPlacement(r.health, r.expected),
    formatEnsureUp(r.ensureUp, r.off),
    ...(r.legacy ?? []),
    ...(deduped === undefined ? [] : [deduped]),
    ...r.missing.map((part) => `RESTART MISSING ${printable(part)}`),
    verdict,
  ];
}

/** What a restart needs from outside; tests replace it to drive a partial failure and its retry without real processes. */
type RestartIo = {
  readonly kill: () => Promise<readonly number[]>;
  readonly cleanup: (home: string) => Promise<LegacyCleanup>;
  readonly dedupe: (home: string) => Promise<EnsureUpDedupe>;
  readonly ensure: (home: string, waitMs: number) => Promise<readonly SupervisorHealth[]>;
  readonly health: (home: string) => readonly SupervisorHealth[];
  readonly waitFresh: (paths: readonly string[], since: number, waitMs: number) => Promise<boolean>;
  readonly waitEnsureUp: (home: string, wanted: boolean, waitMs: number) => Promise<EnsureUpHealth>;
  readonly waitUnit: (home: string, name: string, waitMs: number) => Promise<boolean>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
};

/**
 * One command for the supervised half of the stack: kills the recorded supervisor tree and any orphaned unit, starts
 * one supervisor again, and waits until the supervisor heartbeat, the Discord socket heartbeat (gateway-ws-heartbeat)
 * and all units are up and newer than the moment the restart began. A failed attempt is retried once, and the second
 * verdict names every piece that is still missing and why.
 */
export async function restartSupervisors(
  home: string,
  opts: { readonly timeoutMs?: number; readonly io?: Partial<RestartIo> } = {},
): Promise<RestartResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const io: RestartIo = {
    kill: () => killSupervisorTree(home),
    cleanup: (homePath) => cleanupLegacyPlugins(homePath),
    dedupe: (homePath) => dedupeEnsureUp(homePath),
    ensure: ensureSupervisors,
    health: supervisorHealth,
    waitFresh: (paths, since, waitMs) => waitFresh(paths, since, { timeoutMs: waitMs }),
    waitEnsureUp,
    waitUnit: (homePath, name, waitMs) => waitSupervisorUnit(homePath, name, waitMs),
    sleep: (ms) => Bun.sleep(ms),
    now: Date.now,
    ...opts.io,
  };
  const started = io.now();
  const killed = await io.kill(); // A replacement must not start while an old tree lives, or it exits as a duplicate.
  const legacy = await io.cleanup(home);
  const allKilled = [...killed, ...legacy.killed];
  for (let i = 0; i < 40 && allKilled.some(pidAlive); i++) await io.sleep(250);
  // A child that was not in any record (a pane-mode loop, an idler on a held lock) is only visible now.
  const before = await io.dedupe(home);
  const keptFromCleanup = before.kept;
  const expected = [...CORE_UNITS, ...enabledPluginNames(home)];
  const wanted = !ensureUpOff(home) && isPluginEnabled(home, "ensure-up");
  const beats = [heartbeatPath(home, "supervisor"), join(stateDir(home), WS_HEARTBEAT)];
  const settle = async () => {
    const fresh = await io.waitFresh(beats, started, timeoutMs);
    const ensureUp = await io.waitEnsureUp(home, wanted, fresh ? 15_000 : 0);
    // The cleanup's kept process is live evidence while the old loop record still names the killed holder.
    const keptPlugin =
      keptFromCleanup === undefined ? undefined : pluginHealth(home, ensureUpPlugin, io.now(), pidAlive);

    const ensureUpSeen =
      wanted &&
      !ensureUp.alive &&
      keptFromCleanup !== undefined &&
      keptPlugin?.alive === true &&
      keptPlugin.pid === keptFromCleanup
        ? { ...ensureUp, pid: keptFromCleanup, alive: true }
        : ensureUp;
    const deadline = io.now() + timeoutMs;
    let health = io.health(home);
    const unitsUp = (h: readonly SupervisorHealth[]): boolean => {
      const units = h.find((s) => s.name === "supervisor")?.units ?? [];
      return expected.every((name) => units.some((u) => u.name === name && u.alive));
    };
    // Units started through panes register a moment after the supervisor's own heartbeat, so poll instead of reading once.
    while (!unitsUp(health) && io.now() < deadline) {
      await io.sleep(500);
      health = io.health(home);
    }
    const supervisor = health.find((h) => h.name === "supervisor");
    const ok = fresh && supervisor?.alive === true && unitsUp(health) && (!wanted || ensureUpSeen.alive);
    return { health, ensureUp: ensureUpSeen, ok };
  };
  await io.ensure(home, timeoutMs);
  let attempt = await settle();
  const retried = !attempt.ok;
  if (retried) {
    await io.ensure(home, timeoutMs);
    attempt = await settle();
  }
  // Wait for a live, start-time-matched unit before the second pass; a stale record must not stand in for it.
  if (wanted) await io.waitUnit(home, "ensure-up", 10_000);
  const dupes = mergeEnsureUpDedupe(
    before,
    await io.dedupe(home),
    pidAlive,
    (child) => child.pid === process.pid || strictRecordedAlive(child),
  );
  // The attempt read predates the unit wait and both dedupe passes: always re-read the beat after them.
  const ensureUp = await io.waitEnsureUp(home, wanted, 15_000);
  // The kept process is confirmed ensure-up evidence even while the old loop record still names the killed holder.
  const finalKeptPlugin = dupes.kept === undefined ? undefined : pluginHealth(home, ensureUpPlugin, io.now(), pidAlive);

  const keptAlive =
    wanted && dupes.kept !== undefined && finalKeptPlugin?.alive === true && finalKeptPlugin.pid === dupes.kept;
  const ensureUpFinal =
    keptAlive && !ensureUp.alive && dupes.kept !== undefined ? { ...ensureUp, pid: dupes.kept, alive: true } : ensureUp;
  const dedupeFailed = dupes.failed ?? [];
  const dedupeUnverified = dupes.unverified ?? [];
  const ok =
    attempt.ok &&
    (!wanted || ensureUpFinal.alive) &&
    dedupeFailed.length === 0 &&
    dedupeUnverified.length === 0 &&
    legacy.unverified.length === 0;
  const now = io.now();
  const wsAge = ageMs(beats[1]!, now);
  const missing = ok
    ? []
    : [
        ...restartMissing({
          home,
          since: started,
          expected,
          wanted,
          health: attempt.health,
          ensureUp: ensureUpFinal,
          now,
        }),
        ...(dedupeFailed.length === 0 ? [] : [`ensure-up dedupe failed=${dedupeFailed.join(",")}`]),
        ...(dedupeUnverified.length === 0 ? [] : [`ensure-up dedupe unverified=${dedupeUnverified.join(",")}`]),
        ...(legacy.unverified.length === 0 ? [] : [`legacy unverified=${legacy.unverified.join(",")}`]),
      ];
  return {
    ok,
    elapsedMs: now - started,
    killed: allKilled,
    dupes,
    health: attempt.health,
    expected,
    ensureUp: ensureUpFinal,
    ...(wsAge === undefined ? {} : { wsHeartbeatAgeMs: wsAge }),
    off: !wanted,
    retried,
    missing,
    ...(legacy.lines.length === 0 ? {} : { legacy: legacy.lines }),
  };
}

const beatState = (age: number | undefined): string =>
  age === undefined ? "missing" : `stale ${Math.max(0, Math.round(age / 1000))}s`;

/**
 * What `dori restart` left missing, each piece named with its reason: the supervisor beat, the ws beat, the supervisor
 * itself, a unit, or the ensure-up beat. Empty when the restart settled.
 */
export function restartMissing(opts: {
  readonly home: string;
  readonly since: number;
  readonly expected: readonly string[];
  readonly wanted: boolean;
  readonly health: readonly SupervisorHealth[];
  readonly ensureUp: EnsureUpHealth;
  readonly now: number;
}): string[] {
  const sup = heartbeatPath(opts.home, "supervisor");
  const ws = join(stateDir(opts.home), WS_HEARTBEAT);
  const missing: string[] = [];
  if (!freshSince(sup, opts.since)) missing.push(`supervisor heartbeat ${beatState(ageMs(sup, opts.now))}`);
  if (!freshSince(ws, opts.since)) missing.push(`gateway-ws heartbeat ${beatState(ageMs(ws, opts.now))}`);
  const supervisor = opts.health.find((h) => h.name === "supervisor");
  if (supervisor?.alive !== true)
    missing.push(`supervisor ${supervisor === undefined ? "not running" : `pid=${supervisor.pid ?? "?"} down`}`);
  for (const name of opts.expected) {
    const unit = supervisor?.units.find((u) => u.name === name);
    if (unit === undefined) missing.push(`unit ${name} missing`);
    else if (!unit.alive) missing.push(`unit ${name} pid=${unit.pid ?? "?"} dead`);
  }
  if (opts.wanted && !opts.ensureUp.alive) {
    missing.push(`ensure-up heartbeat ${beatState(opts.ensureUp.heartbeatAgeMs)}`);
  }
  return missing;
}
