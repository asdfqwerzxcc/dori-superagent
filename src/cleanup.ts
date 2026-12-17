import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  children,
  defaultIo,
  scanTree,
  type CleanupFailure,
  type CleanupIo,
  type FileNode,
  type TreeStats,
} from "./cleanup-scan.ts";
import { readJson, writeJson } from "./json-file.ts";
import type { Lane } from "./store-types.ts";

export const SCRATCH_DAYS = 3;
export const REPORTS_DAYS = 30;
export const REPORT_MAX_BYTES = 1024 ** 3;
/** Reports younger than this are never removed, by age or by size (the brief's hard floor). */
const REPORT_KEEP_DAYS = 7;

const DAY = 86_400_000;

export type CleanupRoots = { readonly scratch: readonly string[]; readonly reports: string };

/**
 * The three scratch roots every lane writes and the evidence root. The cache sits next to DORI_HOME, so a home in a
 * test tree keeps its `dori-scratch` there too instead of reaching into the real `~/.cache`.
 */
export const cleanupRoots = (home: string, cache?: string): CleanupRoots => ({
  scratch: [join(home, "tmp"), join(home, ".scratch"), cache ?? join(dirname(resolve(home)), ".cache", "dori-scratch")],
  reports: join(home, "reports"),
});

export type CleanupEntry = {
  readonly path: string;
  readonly root: string;
  readonly kind: "scratch" | "reports";
  readonly reason: "age" | "size";
  readonly bytes: number;
  readonly ageDays: number;
};

export type CleanupPlan = {
  readonly entries: readonly CleanupEntry[];
  readonly kept: number;
  readonly failures: readonly CleanupFailure[];
};

type PlanOptions = {
  readonly roots: CleanupRoots;
  readonly lanes?: readonly Lane[];
  readonly now?: number;
  readonly scratchDays?: number;
  readonly reportsDays?: number;
  readonly maxReportBytes?: number;
  readonly io?: Partial<CleanupIo>;
};

/** A closed lane (`done`, `dropped`, `lost`) owns nothing in progress; every other status is still live work. */
const openLane = (lane: Lane): boolean => lane.status !== "done" && lane.status !== "dropped" && lane.status !== "lost";

const normalized = (path: string): string => resolve(path).replaceAll("\\", "/").toLowerCase();

/** `child` is `parent`, or lives inside it: the test that keeps a deletion from swallowing a lane's checkout. */
const within = (child: string, parent: string): boolean =>
  normalized(child) === normalized(parent) || normalized(child).startsWith(`${normalized(parent)}/`);

const entry = (
  path: string,
  root: string,
  kind: CleanupEntry["kind"],
  reason: CleanupEntry["reason"],
  age: number,
  bytes: number,
): CleanupEntry => ({
  path,
  root,
  kind,
  reason,
  bytes,
  ageDays: Math.floor(age / DAY),
});

/**
 * What an apply would remove, and how many entries it keeps. Scratch entries go by mtime and never take an open
 * lane's key, worktree or cwd with them; report entries go by mtime or one file over the size cap, but nothing from
 * the last seven days, whatever its size.
 */
export const planCleanup = ({
  roots,
  lanes = [],
  now = Date.now(),
  scratchDays = SCRATCH_DAYS,
  reportsDays = REPORTS_DAYS,
  maxReportBytes = REPORT_MAX_BYTES,
  io: ioOverride,
}: PlanOptions): CleanupPlan => {
  const io: CleanupIo = { ...defaultIo, ...ioOverride };
  const live = lanes.filter(openLane);
  const keys = new Set(live.map((lane) => lane.key));
  const worktrees = live
    .map((lane) => lane.worktree)
    .filter((path): path is string => path !== undefined && path !== "")
    .map(normalized);
  const cwds = live
    .map((lane) => lane.cwd)
    .filter((path): path is string => path !== undefined && path !== "")
    .map(normalized);
  const guarded = (name: string, path: string): boolean =>
    keys.has(name) ||
    worktrees.some((tree) => within(path, tree) || within(tree, path)) ||
    cwds.some((cwd) => within(cwd, path));
  const entries: CleanupEntry[] = [];
  const failures: CleanupFailure[] = [];
  let kept = 0;
  const inspect = (path: string): { stats?: TreeStats; failed: boolean } => {
    const before = failures.length;
    const stats = scanTree(path, io, failures, maxReportBytes);
    if (stats === undefined) return { failed: failures.length !== before };
    return { stats, failed: failures.length !== before };
  };
  const bigFiles = (stats: TreeStats): FileNode[] =>
    (stats.overCap ?? [])
      .filter((file) => now - file.mtimeMs >= REPORT_KEEP_DAYS * DAY)
      .sort((a, b) => a.path.localeCompare(b.path));
  for (const root of roots.scratch) {
    for (const { name, path } of children(root, io, failures)) {
      if (guarded(name, path)) {
        kept += 1;
        continue;
      }
      const { stats, failed } = inspect(path);
      if (stats === undefined) continue;
      if (failed) {
        kept += 1;
        continue;
      }
      const age = now - stats.mtimeMs;
      if (age < scratchDays * DAY) {
        kept += 1;
        continue;
      }
      entries.push(entry(path, root, "scratch", "age", age, stats.bytes));
    }
  }
  for (const { name, path } of children(roots.reports, io, failures)) {
    if (name === ".git") continue;
    const { stats, failed } = inspect(path);
    if (stats === undefined) continue;
    if (failed) {
      kept += 1;
      continue;
    }
    const newestAge = now - stats.newestMtimeMs;
    const big = bigFiles(stats);
    if (newestAge < REPORT_KEEP_DAYS * DAY) {
      for (const file of big)
        entries.push(entry(file.path, roots.reports, "reports", "size", now - file.mtimeMs, file.bytes));
      kept += 1;
      continue;
    }
    if (newestAge >= reportsDays * DAY) {
      entries.push(entry(path, roots.reports, "reports", "age", newestAge, stats.bytes));
      continue;
    }
    if (big.length > 0) {
      for (const file of big)
        entries.push(entry(file.path, roots.reports, "reports", "size", now - file.mtimeMs, file.bytes));
      kept += 1;
      continue;
    }
    kept += 1;
  }
  return { entries, kept, failures };
};

type ManifestEntry = Omit<CleanupEntry, "path"> & { readonly path: string };
type Manifest = { readonly date: string; readonly entries: readonly ManifestEntry[] };

/** The deletion list is written before the first removal; a same-day rerun with nothing new leaves it byte-identical. */
const writeManifest = (path: string, date: string, entries: readonly CleanupEntry[]): void => {
  const prior = readJson<Manifest>(path);
  const seen = new Set(prior?.entries.map((e) => e.path) ?? []);
  const added = entries.filter((e) => !seen.has(e.path));
  if (prior !== undefined && added.length === 0) return;
  mkdirSync(dirname(path), { recursive: true });
  const all = [...(prior?.entries ?? []), ...added].sort((a, b) => a.path.localeCompare(b.path));
  writeJson(path, { date, entries: all });
};

type ApplyOptions = {
  readonly stateDir: string;
  readonly now?: number;
  /** The removal, injectable so a test can prove one locked entry does not stop the rest. */
  readonly rm?: (path: string) => void;
};

export type CleanupOutcome = {
  readonly removed: readonly CleanupEntry[];
  readonly failed: readonly { readonly path: string; readonly error: string }[];
  readonly manifest?: string;
};

export const applyCleanup = (
  plan: CleanupPlan,
  {
    stateDir,
    now = Date.now(),
    rm = (path) => rmSync(path, { recursive: true, force: true, maxRetries: 3 }),
  }: ApplyOptions,
): CleanupOutcome => {
  const date = new Date(now).toISOString().slice(0, 10);
  const manifest = plan.entries.length === 0 ? undefined : join(stateDir, "cleanup", `${date}.json`);
  if (manifest !== undefined) writeManifest(manifest, date, plan.entries);
  const removed: CleanupEntry[] = [];
  const failed: { path: string; error: string }[] = plan.failures.map((f) => ({ path: f.path, error: f.error }));
  for (const planned of plan.entries) {
    try {
      rm(planned.path);
      removed.push(planned);
    } catch (e) {
      failed.push({ path: planned.path, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { removed, failed, ...(manifest === undefined ? {} : { manifest }) };
};

export const formatBytes = (bytes: number): string => {
  let value = bytes;
  for (const unit of ["B", "KB", "MB", "GB", "TB"]) {
    if (value < 1024 || unit === "TB")
      return `${value < 10 && unit !== "B" ? value.toFixed(1) : Math.round(value)}${unit}`;
    value /= 1024;
  }
  return `${Math.round(value)}TB`;
};
