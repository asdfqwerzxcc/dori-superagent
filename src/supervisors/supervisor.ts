import { createWriteStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../hooks.ts";
import { PLUGINS } from "../plugins/registry.ts";
import { startLegacyCleanup } from "../plugins/legacy.ts";
import { pluginRunEntry } from "../plugins/plugin.ts";
import { isPluginEnabled, removePluginRecord, writePluginRecord } from "../plugins/state.ts";
import { waitDutyFree } from "../duty-instance.ts";
import { claimSupervisor, killTree } from "../supervisor-run.ts";
import { processStartTimeMs } from "../process-liveness.ts";
import { cliOutsideInstalled, pidAlive, stateDir, writeSupervisorRecord, type UnitRecord } from "../supervisors.ts";
import { CORE_UNITS, unitSpecs, type Unit } from "./core-units.ts";
import { runHeadlessUnit } from "./headless-unit.ts";
import { placementNotes } from "./placement-notes.ts";
import { unitPaneLayer } from "./unit-mode.ts";
import type { PaneUnit, PlacedUnit } from "./panes.ts";
import { runPluginUnit } from "./plugins.ts";
import { spawnPluginChild } from "./plugin-spawn.ts";
import { paneCommand, runUnitInPane } from "./units.ts";
import { DEFAULT_MAX_LANES, DEFAULT_MAX_STARTS, readLoopCaps, type LoopCaps } from "../loop-caps.ts";
const BEAT_MS = 30_000;
const ORDER: readonly string[] = [...CORE_UNITS, ...PLUGINS.map((p) => p.name)];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/**
 * One supervisor for every long-lived child, each a separate process: a pane in `dori-ops` when a runtime answers, else
 * the same headless child. Output: `SUPERVISED <event>` lines and a record plus beat every 30 s.
 */
export async function runSupervisor(): Promise<never> {
  const home = process.env["DORI_HOME"] ?? join(homedir(), ".dori");
  const state = stateDir(home);
  mkdirSync(state, { recursive: true });
  const cli = join(import.meta.dir, "..", "cli.ts");
  const pluginRun = pluginRunEntry();
  const logs = {
    gateway: createWriteStream(join(state, "gateway.log"), { flags: "a" }),
    loops: createWriteStream(join(state, "loops.log"), { flags: "a" }),
    supervisor: createWriteStream(join(state, "supervisor.log"), { flags: "a" }),
  };
  let writeNow: () => void = () => {};
  const notes = placementNotes(() => writeNow());
  const stamp = () => new Date().toISOString().slice(11, 19);
  const log = (line: string) => {
    notes.log(line);
    const text = `${stamp()} ${line}\n`;
    logs.supervisor.write(text);
    process.stdout.write(text);
  };
  const refusal = claimSupervisor(home, state);
  if (refusal !== undefined) {
    log(`SUPERVISOR_EXIT ${refusal}`);
    process.exit(0);
  }
  const warning = cliOutsideInstalled(cli);
  if (warning !== undefined) log(warning);
  await startLegacyCleanup(home, log);
  const units = new Map<string, UnitRecord>();
  const pluginStarted = new Map<string, number>();
  const startedOf = (pid: number): number => processStartTimeMs(pid) ?? Date.now();
  const list = (): UnitRecord[] =>
    ORDER.map((name) => units.get(name))
      .filter((u): u is UnitRecord => u !== undefined)
      .map((u) => {
        const fallback = notes.fallback(u.name);
        return fallback === undefined ? u : { ...u, fallback };
      });
  const startedAt = Date.now();
  const write = () => {
    const panesUnavailable = notes.panesUnavailable();
    writeSupervisorRecord(home, {
      name: "supervisor",
      pid: process.pid,
      startedAt,
      units: list(),
      ...(panesUnavailable === undefined ? {} : { panesUnavailable }),
      at: Date.now(),
    });
  };
  writeNow = write;
  const beat = () => {
    const at = new Date().toISOString();
    try {
      writeFileSync(join(state, "supervisor-heartbeat"), at);
      // The DoriGatewayGuard task still reads gateway-heartbeat; keep the compatibility file in lockstep.
      writeFileSync(join(state, "gateway-heartbeat"), at);
    } catch {}
    write();
    for (const unit of units.values()) {
      const began = pluginStarted.get(unit.name);
      if (began === undefined) continue;
      writePluginRecord(home, { name: unit.name, pid: unit.pid, startedAt: began, at: Date.now() });
    }
  };
  beat();
  setInterval(beat, BEAT_MS).unref();
  let loopCaps: LoopCaps = {};
  try {
    loopCaps = readLoopCaps(home);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    log(
      `SUPERVISED loop_caps_invalid reason=${e.message.split("\n")[0] ?? ""} defaults=${DEFAULT_MAX_LANES}/${DEFAULT_MAX_STARTS}`,
    );
  }
  const panes = await unitPaneLayer({ home, env: process.env, log, sleep });
  const paneUnit = (name: string, entry: string, args: readonly string[]): PaneUnit => ({
    name,
    command: paneCommand(process.execPath, [entry, ...args], panes?.shell ?? "sh"),
    marker: [entry, ...args],
    program: process.execPath,
  });
  const specs: readonly Unit[] = unitSpecs(cli, loopCaps);
  const runHeadless = (spec: Unit): Promise<never> =>
    runHeadlessUnit({
      home,
      cli,
      spec,
      logStream: logs[spec.log],
      onStart: (pid) => {
        units.set(spec.name, { name: spec.name, pid, at: Date.now(), startedAt: startedOf(pid) });
        write();
      },
      onExit: () => {
        units.delete(spec.name);
        write();
      },
      log,
      sleep,
    });
  const unplace =
    (name: string) =>
    (placed: PlacedUnit | undefined): void => {
      const cur = units.get(name);
      if (cur !== undefined) {
        units.set(name, {
          name: cur.name,
          pid: cur.pid,
          at: cur.at,
          ...(cur.startedAt === undefined ? {} : { startedAt: cur.startedAt }),
        });
        write();
        return;
      }
      if (placed === undefined) return;
      units.set(name, { name, pid: placed.pid, at: Date.now(), startedAt: startedOf(placed.pid) });
      write();
    };
  const pluginStart =
    (name: string) =>
    (pid: number, pane?: string): void => {
      const [at, began] = [Date.now(), startedOf(pid)];
      pluginStarted.set(name, began);
      units.set(name, { name, pid, at, startedAt: began, ...(pane === undefined ? {} : { pane }) });
      if (pane !== undefined) notes.clear(name);
      writePluginRecord(home, { name, pid, startedAt: began, at });
      write();
    };
  const pluginStop = (name: string) => (): void => {
    pluginStarted.delete(name);
    units.delete(name);
    removePluginRecord(home, name);
    write();
  };
  for (const plugin of PLUGINS) {
    const enabled = () => isPluginEnabled(home, plugin.name);
    const headless = () =>
      runPluginUnit({
        name: plugin.name,
        spawnChild: () => spawnPluginChild(home, plugin.name, pluginRun, (chunk) => logs.loops.write(chunk)),
        stopChild: (pid) => killTree(pid),
        isEnabled: enabled,
        onStart: (pid) => pluginStart(plugin.name)(pid),
        onStop: pluginStop(plugin.name),
        log,
        sleep,
      });
    if (panes === undefined) {
      void headless();
      continue;
    }
    const unit = paneUnit(plugin.name, pluginRun, [plugin.name]);
    void runUnitInPane({
      name: plugin.name,
      place: () => panes.units.place(unit),
      close: (pane) => panes.units.close(pane),
      headless,
      enabled,
      onStart: (placed) => pluginStart(plugin.name)(placed.pid, placed.pane.id),
      onExit: pluginStop(plugin.name),
      onUnplace: unplace(plugin.name),
      alive: pidAlive,
      log,
      sleep,
    });
  }
  const startCore = (spec: Unit): void => {
    const headless = () => runHeadless(spec);
    if (panes === undefined) {
      void headless();
      return;
    }
    const entry = spec.entry(home, cli);
    if (!existsSync(entry)) {
      log(`SUPERVISED ${spec.name}_entry_missing path=${entry} headless=1`);
      void headless();
      return;
    }
    const unit = paneUnit(spec.name, entry, spec.args);
    void runUnitInPane({
      name: spec.name,
      place: () => panes.units.place(unit),
      close: (pane) => panes.units.close(pane),
      headless,
      onStart: (placed) => {
        notes.clear(spec.name);
        units.set(spec.name, {
          name: spec.name,
          pid: placed.pid,
          at: Date.now(),
          startedAt: startedOf(placed.pid),
          pane: placed.pane.id,
        });
        write();
      },
      onExit: () => {
        units.delete(spec.name);
        write();
      },
      onUnplace: unplace(spec.name),
      alive: pidAlive,
      log,
      sleep,
    });
  };
  log(`SUPERVISED ready units=${ORDER.join(",")} cli=${cli} ppid=${process.ppid}`);
  for (const spec of specs) {
    if (spec.name !== "duty") {
      startCore(spec);
      continue;
    }
    // A duty an older supervisor or a pane left behind keeps its lock: wait for it, never spawn a second loop beside it.
    void waitDutyFree(home, { log, sleep }).then(
      () => startCore(spec),
      (e: unknown) => log(`SUPERVISED duty_wait_failed reason=${e instanceof Error ? e.message : String(e)}`),
    );
  }
  await new Promise<never>(() => {});
  throw new Error("unreachable");
}
if (import.meta.main) await runSupervisor();
