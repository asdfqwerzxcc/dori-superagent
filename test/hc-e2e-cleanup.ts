import { execFileSync } from "node:child_process";
import { pidAlive, processStartTimeMs } from "../src/process-liveness.ts";
import { killSupervisorTree, recordedChildren } from "../src/supervisor-run.ts";

type Proc = {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
  readonly startedAt: number;
  readonly cmd: string;
};

const run = async (argv: string[], env: Record<string, string | undefined>) => {
  const p = Bun.spawn(argv, { windowsHide: true, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};

const createdMs = (value: unknown): number => {
  const text = String(value);
  const fileTime = /\/Date\((\d+)\)\//.exec(text);
  if (fileTime !== null) return Number(fileTime[1]);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
};

const allProcesses = async (): Promise<Proc[]> => {
  if (process.platform === "win32") {
    const script =
      "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress";
    const r = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], process.env);
    const raw = r.out.trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Record<string, unknown> | Record<string, unknown>[];
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.map((row) => ({
      pid: Number(row["ProcessId"]),
      ppid: Number(row["ParentProcessId"]),
      name: String(row["Name"] ?? ""),
      startedAt: createdMs(row["CreationDate"]),
      cmd: String(row["CommandLine"] ?? ""),
    }));
  }
  const out = execFileSync("ps", ["-eo", "pid=,ppid=,lstart=,args="], { encoding: "utf8", windowsHide: true });
  return out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
    if (m === null) return [];
    const cmd = m[4] ?? "";
    return [
      { pid: Number(m[1]), ppid: Number(m[2]), name: cmd.split(" ")[0] ?? "", startedAt: Date.parse(m[3] ?? ""), cmd },
    ];
  });
};

const baseName = (p: Proc | undefined): string => (p === undefined ? "" : (p.name.split(/[\\/]/).pop() ?? ""));
const isHc = (p: Proc | undefined): boolean => /^hc(\.exe)?$/i.test(baseName(p));

const confirmed = (p: Proc): boolean => {
  const at = processStartTimeMs(p.pid);
  return at !== null && Math.abs(at - p.startedAt) <= 2_000;
};

const descendants = (rows: readonly Proc[], pid: number): number[] =>
  rows.filter((row) => row.ppid === pid).flatMap((row) => [...descendants(rows, row.pid), row.pid]);

const killTree = (pid: number): void => {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {}
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
};

const waitGone = async (pid: number, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && pidAlive(pid)) await Bun.sleep(100);
};

/** The core this suite started: its pid and the OS start time read at that moment. */
export type CoreRecord = { readonly pid: number; readonly startedAt: number | null };

/**
 * True only when the OS reports the very start time recorded for this suite's core. A reused pid and an unreadable
 * start time are both refused, since neither proves the process is the one the suite started.
 */
export const coreOwned = (core: CoreRecord, readStart: (pid: number) => number | null = processStartTimeMs): boolean =>
  core.startedAt !== null && readStart(core.pid) === core.startedAt;

/** Kills the recorded core only when its identity is proven; returns false and kills nothing otherwise. */
export const killRecordedCore = (
  core: CoreRecord | undefined,
  deps: { readonly readStart?: (pid: number) => number | null; readonly kill?: (pid: number) => void } = {},
): boolean => {
  if (core === undefined || !coreOwned(core, deps.readStart)) return false;
  (deps.kill ?? killTree)(core.pid);
  return true;
};

/** Ends the detached supervisors `dori up` left in a test home; they call back into hc and restart a stopped core. */
export async function endLoops(homes: readonly string[]): Promise<void> {
  for (const home of homes) {
    try {
      await killSupervisorTree(home);
    } catch {}
  }
}

/** Recorded children still alive after the kill whose identity could not be proven: reported, never killed blindly. */
export function unprovenLoops(homes: readonly string[]): number {
  let unproven = 0;
  for (const home of homes) {
    for (const child of recordedChildren(home)) {
      const seen = processStartTimeMs(child.pid);
      const stranger = seen !== null && Math.abs(seen - child.at) > 2_000;
      if (child.pid !== process.pid && pidAlive(child.pid) && !stranger) unproven += 1;
    }
  }
  return unproven;
}

/** Asks the isolated core to stop; it parks terminals, so its holders are what endSessionProcesses must end. */
export async function stopServer(env: Record<string, string | undefined>): Promise<void> {
  await run(["hc", "--json", "server", "stop"], env);
}

/**
 * Ends every process whose command line names this run's session: a holder and its parked terminals, and the core that
 * owns the holder. A loop inside a parked terminal would otherwise reconnect and start a fresh core. Every kill is
 * confirmed by pid and OS start time, so a reused pid is never touched. The recorded core is killed only when its
 * identity matches; otherwise it is left alive and counted in `leftover`.
 */
export async function endSessionProcesses(
  session: string,
  core?: CoreRecord,
): Promise<{ ended: number; leftover: number }> {
  let ended = 0;
  for (let round = 0; round < 10; round++) {
    const rows = await allProcesses();
    const matched = rows.filter((p) => p.cmd.includes(session) && p.pid !== process.pid);
    if (matched.length === 0) break;
    const targets = new Map<number, Proc>();
    for (const p of matched) {
      const parent = rows.find((row) => row.pid === p.ppid);
      if (/hold/.test(p.cmd) && isHc(p) && isHc(parent)) targets.set((parent as Proc).pid, parent as Proc);
      else targets.set(p.pid, p);
    }
    for (const target of targets.values()) {
      if (!confirmed(target)) continue;
      const pids = process.platform === "win32" ? [target.pid] : [...descendants(rows, target.pid), target.pid];
      for (const pid of pids) {
        killTree(pid);
        ended += 1;
      }
    }
    await Bun.sleep(250);
  }
  const killedCore = killRecordedCore(core);
  if (killedCore && core !== undefined) {
    ended += 1;
    await waitGone(core.pid, 2_000);
  }
  const seenCore = core === undefined ? null : processStartTimeMs(core.pid);
  const strangerCore = core !== undefined && seenCore !== null && seenCore !== core.startedAt;
  const unprovenCore = core !== undefined && !killedCore && !strangerCore && pidAlive(core.pid) ? 1 : 0;
  const leftover =
    (await allProcesses()).filter((p) => p.cmd.includes(session) && p.pid !== process.pid).length + unprovenCore;
  return { ended, leftover };
}
