import {
  appendFileSync,
  closeSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { pidAlive, processStartTime } from "./process-identity.ts";
import type { ReviewSandboxCleanupOptions } from "./review-sandbox.ts";

export type OrphanSandbox = {
  readonly path: string;
  readonly job: string;
  readonly at: number;
  readonly error: string;
};

const ORPHAN_FILE = (root: string): string => join(root, "state", "reviews", "orphan-sandboxes.txt");
const ORPHAN_DIR = (root: string): string => join(root, "state", "reviews", "orphans");
const ORPHAN_LOCK = (root: string): string => join(root, "state", "reviews", "orphan-sandboxes.txt.lock");
/** A dead lock owner may be taken over only after this age, to avoid racing a slow writer. */
const ORPHAN_LOCK_STALE_MS = 60_000;
const DEFAULT_ORPHAN_LOCK_ATTEMPTS = 40;
const DEFAULT_ORPHAN_LOCK_DELAY_MS = 25;

const waitSync = (ms: number): void => {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const errorText = (e: unknown): string => {
  const text = e instanceof Error ? e.message : String(e);
  return text.split(/\r?\n/)[0] ?? text;
};

const parseOrphan = (line: string): OrphanSandbox | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    if (value === null || typeof value !== "object") return undefined;
    const record = value as Partial<OrphanSandbox>;
    return typeof record.path === "string" &&
      typeof record.job === "string" &&
      typeof record.at === "number" &&
      typeof record.error === "string"
      ? { path: record.path, job: record.job, at: record.at, error: record.error }
      : undefined;
  } catch {
    return undefined;
  }
};

const readOrphanFile = (path: string): OrphanSandbox[] => {
  try {
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        const record = parseOrphan(line);
        return record === undefined ? [] : [record];
      });
  } catch {
    return [];
  }
};

const fallbackFiles = (root: string): string[] => {
  try {
    return readdirSync(ORPHAN_DIR(root))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(ORPHAN_DIR(root), name));
  } catch {
    return [];
  }
};

const readOrphans = (root: string): OrphanSandbox[] => [
  ...readOrphanFile(ORPHAN_FILE(root)),
  ...fallbackFiles(root).flatMap(readOrphanFile),
];

const writeOrphans = (root: string, records: readonly OrphanSandbox[]): void => {
  const path = ORPHAN_FILE(root);
  if (records.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(join(root, "state", "reviews"), { recursive: true });
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, { mode: 0o600 });
};

type OrphanLock = { readonly pid: number; readonly startTime: number | null; readonly at: number };

const lockOwnerAlive = (owner: OrphanLock): boolean =>
  owner.startTime !== null && pidAlive(owner.pid) && processStartTime(owner.pid) === owner.startTime;

const readLock = (path: string): OrphanLock | undefined => {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (value === null || typeof value !== "object") return undefined;
    const lock = value as Partial<OrphanLock>;
    return typeof lock.pid === "number" &&
      (typeof lock.startTime === "number" || lock.startTime === null) &&
      typeof lock.at === "number"
      ? { pid: lock.pid, startTime: lock.startTime, at: lock.at }
      : undefined;
  } catch {
    return undefined;
  }
};

const withLock = <T>(
  root: string,
  fn: () => T,
  opts: Pick<ReviewSandboxCleanupOptions, "now" | "wait" | "orphanLockAttempts" | "orphanLockDelayMs"> = {},
): T => {
  const path = ORPHAN_LOCK(root);
  const attempts = Math.max(1, opts.orphanLockAttempts ?? DEFAULT_ORPHAN_LOCK_ATTEMPTS);
  const wait = opts.wait ?? waitSync;
  const now = opts.now ?? Date.now;
  mkdirSync(join(root, "state", "reviews"), { recursive: true });
  let fd: number | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fd = openSync(path, "wx", 0o600);
      const body: OrphanLock = { pid: process.pid, startTime: processStartTime(process.pid), at: now() };
      writeFileSync(fd, JSON.stringify(body));
      fsyncSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const owner = readLock(path);
      if (owner !== undefined && now() - owner.at >= ORPHAN_LOCK_STALE_MS && !lockOwnerAlive(owner)) {
        console.warn(`[dori] taking over stale review orphan lock pid=${owner.pid}`);
        rmSync(path, { force: true });
        attempt--;
        continue;
      }
      if (attempt + 1 < attempts) wait(opts.orphanLockDelayMs ?? DEFAULT_ORPHAN_LOCK_DELAY_MS);
    }
  }
  if (fd === undefined) throw new Error("review orphan lock is busy");
  try {
    return fn();
  } finally {
    closeSync(fd);
    rmSync(path, { force: true });
  }
};

const appendFallback = (root: string, record: OrphanSandbox): void => {
  mkdirSync(ORPHAN_DIR(root), { recursive: true });
  appendFileSync(join(ORPHAN_DIR(root), `orphan-${process.pid}.jsonl`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
};

export function recordOrphan(
  root: string,
  record: OrphanSandbox,
  opts: ReviewSandboxCleanupOptions = {},
): string | undefined {
  try {
    withLock(root, () => writeOrphans(root, [...readOrphans(root), record]), opts);
    return undefined;
  } catch (e) {
    try {
      appendFallback(root, record);
      return `; orphan record saved without lock: ${errorText(e)}`;
    } catch (fallbackError) {
      return `; could not record orphan: ${errorText(fallbackError)}`;
    }
  }
}

export function sweepReviewSandboxOrphans(
  root: string,
  opts: ReviewSandboxCleanupOptions = {},
): { readonly attempted: number; readonly removed: number; readonly remaining: number } {
  const sweep = (records: readonly OrphanSandbox[]) => {
    const remaining: OrphanSandbox[] = [];
    let removed = 0;
    for (const record of records) {
      try {
        (opts.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true })))(record.path);
        removed++;
      } catch (e) {
        remaining.push({ ...record, error: errorText(e), at: (opts.now ?? Date.now)() });
      }
    }
    return { removed, remaining };
  };
  try {
    return withLock(
      root,
      () => {
        const records = readOrphans(root);
        const result = sweep(records);
        writeOrphans(root, result.remaining);
        return { attempted: records.length, removed: result.removed, remaining: result.remaining.length };
      },
      opts,
    );
  } catch {
    const primary = readOrphanFile(ORPHAN_FILE(root));
    const fallback = fallbackFiles(root).map((path) => ({ path, records: readOrphanFile(path) }));
    const records = [...primary, ...fallback.flatMap((file) => file.records)];
    const primaryResult = sweep(primary);
    let removed = primaryResult.removed;
    let remainingFallback = 0;
    for (const file of fallback) {
      const result = sweep(file.records);
      removed += result.removed;
      remainingFallback += result.remaining.length;
      if (result.remaining.length === 0) rmSync(file.path, { force: true });
      else
        writeFileSync(file.path, `${result.remaining.map((record) => JSON.stringify(record)).join("\n")}\n`, {
          mode: 0o600,
        });
    }
    return {
      attempted: records.length,
      removed,
      remaining: primaryResult.remaining.length + remainingFallback,
    };
  }
}
