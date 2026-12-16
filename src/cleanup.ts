import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readJson, writeJson } from "./json-file.ts";
import type { Lane } from "./store-types.ts";

export const SCRATCH_DAYS = 3;
export const REPORTS_DAYS = 30;
export const REPORT_MAX_BYTES = 1024 ** 3;
/** Reports younger than this are never removed, by age or by size (the brief's hard floor). */
export const REPORT_KEEP_DAYS = 7;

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

export type CleanupPlan = { readonly entries: readonly CleanupEntry[]; readonly kept: number };

type PlanOptions = {
  readonly roots: CleanupRoots;
  readonly lanes?: readonly Lane[];
  readonly now?: number;
  readonly scratchDays?: number;
  readonly reportsDays?: number;
  readonly maxReportBytes?: number;
};

/** A closed lane (`done`, `dropped`, `lost`) owns nothing in progress; every other status is still live work. */
const openLane = (lane: Lane): boolean => lane.status !== "done" && lane.status !== "dropped" && lane.status !== "lost";

const normalized = (path: string): string => resolve(path).replaceAll("\\", "/").toLowerCase();

/** `child` is `parent`, or lives inside it: the test that keeps a deletion from swallowing a lane's checkout. */
const within = (child: string, parent: string): boolean =>
  normalized(child) === normalized(parent) || normalized(child).startsWith(`${normalized(parent)}/`);

/** A path's own size: symlinks count as links, never followed, so a loop cannot hang the sweep. */
const measure = (path: string): number => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of readdirSync(path)) {
    try {
      total += measure(join(path, name));
    } catch {
      // An entry that vanished mid-walk costs its own bytes, never the sweep.
    }
  }
  return total;
};

const entry = (
  path: string,
  root: string,
  kind: CleanupEntry["kind"],
  reason: CleanupEntry["reason"],
  age: number,
) => ({
  path,
  root,
  kind,
  reason,
  bytes: measure(path),
  ageDays: Math.floor(age / DAY),
});

const children = (root: string): { name: string; path: string }[] => {
  try {
    return readdirSync(root, { withFileTypes: true }).map((e) => ({ name: e.name, path: join(root, e.name) }));
  } catch {
    return []; // a root no lane has created yet
  }
};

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
}: PlanOptions): CleanupPlan => {
  const live = lanes.filter(openLane);
  const keys = new Set(live.map((lane) => lane.key));
  const trees = live
    .flatMap((lane) => [lane.worktree, lane.cwd])
    .filter((path): path is string => path !== undefined && path !== "")
    .map(normalized);
  const guarded = (name: string, path: string): boolean =>
    keys.has(name) || trees.some((tree) => within(path, tree) || within(tree, path));
  const entries: CleanupEntry[] = [];
  let kept = 0;
  for (const root of roots.scratch) {
    for (const { name, path } of children(root)) {
      if (guarded(name, path)) {
        kept += 1;
        continue;
      }
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (st === undefined) continue;
      const age = now - st.mtimeMs;
      if (age < scratchDays * DAY) {
        kept += 1;
        continue;
      }
      entries.push(entry(path, root, "scratch", "age", age));
    }
  }
  for (const { name, path } of children(roots.reports)) {
    if (name === ".git") continue;
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st === undefined) continue;
    const age = now - st.mtimeMs;
    if (age < REPORT_KEEP_DAYS * DAY) {
      kept += 1;
      continue;
    }
    const big = st.isFile() && st.size > maxReportBytes;
    if (age < reportsDays * DAY && !big) {
      kept += 1;
      continue;
    }
    entries.push(entry(path, roots.reports, "reports", age >= reportsDays * DAY ? "age" : "size", age));
  }
  return { entries, kept };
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
  const failed: { path: string; error: string }[] = [];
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
