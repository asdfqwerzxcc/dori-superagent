import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanEnsureUpProcesses } from "../src/ensure-up-scan.ts";
import { dedupeEnsureUp } from "../src/supervise-home.ts";
import { pidAlive, processStartTimeMs, terminateProcess } from "../src/process-liveness.ts";
import type { Exec } from "../src/runtime/exec.ts";
import { writeSupervisorRecord } from "../src/supervisors.ts";

const HOME = "/home/u/.dori";
const ENTRY = "/home/u/.dori/src/src/plugins/run.ts";

const psWithEnv =
  (rows: readonly { pid: number; command: string; env: string }[]): Exec =>
  async (cmd, argv) => {
    if (cmd !== "ps") return { code: 1, stdout: "", stderr: "" };
    if (argv.includes("-A")) {
      return { code: 0, stdout: rows.map((r) => ` ${r.pid} ${r.command}`).join("\n"), stderr: "" };
    }
    const pid = Number(argv[2]);
    return { code: 0, stdout: rows.find((r) => r.pid === pid)?.env ?? "", stderr: "" };
  };

const waitForFile = (dir: string, name: string): { ready: Promise<void>; close: () => void } => {
  const signal = Promise.withResolvers<void>();
  const watcher = watch(dir, (_event, file) => {
    if (String(file) === name) signal.resolve();
  });
  return { ready: signal.promise, close: () => watcher.close() };
};

describe("the ensure-up scan is home-scoped", () => {
  test("a home that only shares a prefix with DORI_HOME is another home", async () => {
    const command = `bun ${ENTRY} ensure-up`;
    const exec = psWithEnv([
      { pid: 101, command, env: `bun ${ENTRY} ensure-up DORI_HOME=/home/u/.dori2` },
      { pid: 102, command, env: `bun ${ENTRY} ensure-up DORI_HOME=/home/u/.dori` },
      { pid: 103, command, env: `bun ${ENTRY} ensure-up DORI_HOME=/home/u/.dori/` },
      { pid: 104, command, env: `bun ${ENTRY} ensure-up DORI_HOME=/home/u/.dori-work` },
    ]);
    expect(
      await scanEnsureUpProcesses({ home: HOME, entry: ENTRY, exec, platform: "linux", started: () => 111 }),
    ).toEqual([
      { pid: 102, startedAt: 111 },
      { pid: 103, startedAt: 111 },
    ]);
  });

  test("a duplicate running under another DORI_HOME is not killed, and this home's unit is kept", async () => {
    const entry = join(import.meta.dir, "fixtures", "ensure-up-child.ts");
    const home = mkdtempSync(join(tmpdir(), "dori-crosshome-home-"));
    const other = mkdtempSync(join(tmpdir(), "dori-crosshome-other-"));
    mkdirSync(join(home, "state"), { recursive: true });
    mkdirSync(join(other, "state"), { recursive: true });
    const spawn = (childHome: string) =>
      Bun.spawn([process.execPath, entry, "ensure-up"], {
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
        env: { ...process.env, DORI_HOME: childHome },
      });
    const keeperReady = waitForFile(home, "ready");
    const foreignReady = waitForFile(other, "ready");
    const keeper = spawn(home);
    const foreign = spawn(other);
    try {
      await Promise.all([keeperReady.ready, foreignReady.ready]);
      const keeperStart = processStartTimeMs(keeper.pid);
      if (keeperStart === null) throw new Error("this host does not report the keeper's OS start");
      writeSupervisorRecord(home, {
        name: "supervisor",
        pid: 7001,
        startedAt: Date.now(),
        units: [{ name: "ensure-up", pid: keeper.pid, at: keeperStart, startedAt: keeperStart }],
        at: Date.now(),
      });
      const killed: number[] = [];
      const result = await dedupeEnsureUp(home, {
        keep: true,
        graceMs: 500,
        kill: (pid) => {
          killed.push(pid);
          try {
            process.kill(pid);
          } catch {}
          return true;
        },
        scan: () => scanEnsureUpProcesses({ home, entry }),
      });
      expect(killed).toEqual([]);
      expect(result.killed).toEqual([]);
      expect(result.kept).toBe(keeper.pid);
      expect(pidAlive(keeper.pid)).toBe(true);
      expect(pidAlive(foreign.pid)).toBe(true);
    } finally {
      keeperReady.close();
      foreignReady.close();
      for (const child of [keeper, foreign]) {
        try {
          terminateProcess(child.pid);
        } catch {}
      }
      await Promise.all([keeper.exited, foreign.exited]);
    }
  });
});
