import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lockHolder, type LockHolder } from "./loop-lock.ts";
import { pidAlive, processStartTime } from "./process-identity.ts";

/**
 * A running duty process as it registered itself under `<home>/duty/instances`. The lock permits one, so this registry
 * is how `dori duty status` counts what really runs instead of reading the lock file alone, which a dead owner leaves
 * behind as a "running" lock.
 */
export type DutyInstance = { readonly pid: number; readonly startedAt: number | null; readonly at: number };

/** A test seam for the OS facts a registry read needs. */
type Probe = { readonly alive?: (pid: number) => boolean; readonly started?: (pid: number) => number | null };

const SLACK_MS = 10_000;
const dir = (home: string): string => join(home, "duty", "instances");
const file = (home: string, me: DutyInstance): string => join(dir(home), `${me.pid}-${me.startedAt ?? "unknown"}.json`);

/** Records this process as a running duty. A home that cannot hold the file still runs one duty: the lock is the guard. */
export function registerDuty(home: string, at: number = Date.now()): DutyInstance | undefined {
  const me: DutyInstance = { pid: process.pid, startedAt: processStartTime(process.pid), at };
  try {
    mkdirSync(dir(home), { recursive: true });
    writeFileSync(file(home, me), JSON.stringify(me));
    return me;
  } catch {
    return undefined;
  }
}

export function unregisterDuty(home: string, me: DutyInstance): void {
  try {
    rmSync(file(home, me), { force: true });
  } catch {
    // a registry file that cannot be removed is pruned by the next read, which proves its pid dead
  }
}

const instanceOf = (raw: unknown): DutyInstance | undefined => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const pid: unknown = Reflect.get(raw, "pid");
  const startedAt: unknown = Reflect.get(raw, "startedAt");
  const at: unknown = Reflect.get(raw, "at");
  if (typeof pid !== "number" || typeof at !== "number") return undefined;
  if (typeof startedAt !== "number" && startedAt !== null) return undefined;
  return { pid, startedAt, at };
};

const proven = (
  me: DutyInstance,
  alive: (pid: number) => boolean,
  started: (pid: number) => number | null,
): boolean => {
  if (!alive(me.pid)) return false;
  if (me.startedAt === null) return true;
  const began = started(me.pid);
  // An unreadable start time is doubt, and doubt keeps the entry: a live duty is never hidden by a failed read.
  return began === null || Math.abs(began - me.startedAt) <= SLACK_MS;
};

/** Every registered instance the OS still proves, pruning the files whose pid died or was reused by another process. */
export function liveDuties(home: string, probe: Probe = {}): DutyInstance[] {
  const alive = probe.alive ?? pidAlive;
  const started = probe.started ?? processStartTime;
  let names: string[];
  try {
    names = readdirSync(dir(home));
  } catch {
    return [];
  }
  const found: DutyInstance[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir(home), name);
    let me: DutyInstance | undefined;
    try {
      me = instanceOf(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      me = undefined;
    }
    if (me !== undefined && proven(me, alive, started)) {
      found.push(me);
      continue;
    }
    try {
      rmSync(path, { force: true });
    } catch {
      // an unreadable or locked file is left for the next read
    }
  }
  return found.sort((a, b) => a.pid - b.pid);
}

/**
 * The pids `dori duty status` reports: the registered instances plus a live lock owner from before the registry, so an
 * older binary's duty is counted rather than hidden.
 */
export function dutyPids(home: string, probe: Probe = {}): number[] {
  const pids = new Set(liveDuties(home, probe).map((me) => me.pid));
  const lock = lockHolder(join(home, "duty", "lock"));
  if (typeof lock === "object" && lock.alive) pids.add(lock.pid);
  return [...pids].sort((a, b) => a - b);
}

export type WaitDutyFreeOptions = {
  readonly log?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollMs?: number;
  /** Test seam: the lock read. */
  readonly lock?: (path: string) => LockHolder | "missing" | "corrupt";
};

/**
 * Waits until nothing else holds this home's duty lock, and reports how many other live holders it saw. The supervisor
 * asks before starting its duty unit, so a duty an older supervisor or a pane left behind is never joined by a second
 * loop: one `duty_duplicate` line per holder pid, and the distinct holder count is the duplicate-start counter.
 */
export async function waitDutyFree(home: string, opts: WaitDutyFreeOptions = {}): Promise<number> {
  const log = opts.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const read = opts.lock ?? lockHolder;
  const holders = new Set<number>();
  for (;;) {
    const held = read(join(home, "duty", "lock"));
    if (typeof held !== "object" || !held.alive) {
      if (holders.size > 0) log(`SUPERVISED duty_single_instance duplicates=${holders.size}`);
      return holders.size;
    }
    if (!holders.has(held.pid)) {
      holders.add(held.pid);
      log(
        `SUPERVISED duty_duplicate pid=${held.pid} count=${holders.size} (a live duty owns the lock; not starting a second)`,
      );
    }
    await sleep(opts.pollMs ?? 5_000);
  }
}
