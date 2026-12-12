/**
 * One managed root for every directory a test, a fixture or a capture script creates: `<DORI_HOME>/state/test-tmp`
 * unless `DORI_TEST_TMP` names another. A value that is not absolute is taken under the user's home, which is the one
 * form that names the same directory on another machine `hc run --on` opens a lane on. Nothing lands in the OS temp
 * dir, so a run that leaks cannot scatter `dori-*` entries across %TEMP% for the next cleanup to hunt.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

export const TEST_TMP_ENV = "DORI_TEST_TMP";
/** The default root as a path under the home dir: what a remote lane is given, so it resolves the same place there. */
export const HOME_RELATIVE_ROOT = join(".dori", "state", "test-tmp");
export const DEFAULT_AGE_MS = 24 * 60 * 60 * 1000;

const UNIT_MS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export const doriHome = (env: NodeJS.ProcessEnv = process.env, home = homedir()): string =>
  env["DORI_HOME"]?.trim() || join(home, ".dori");

export const testTmpRoot = (env: NodeJS.ProcessEnv = process.env, home = homedir()): string => {
  const given = env[TEST_TMP_ENV]?.trim();
  if (given !== undefined && given !== "") return isAbsolute(given) ? given : join(home, given);
  return join(doriHome(env, home), "state", "test-tmp");
};

/**
 * What a lane opened with `hc run --on` is given: the root as a path relative to the home dir, in the remote's own
 * separators, so both machines keep the directory in one place under their own home. An absolute local override, or a
 * home the other machine does not share, names nothing portable, and the remote resolves its own default instead.
 */
export const remoteTestTmp = (env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined => {
  const given = env[TEST_TMP_ENV]?.trim();
  if (given !== undefined && given !== "") return isAbsolute(given) ? undefined : given;
  const rel = relative(home, testTmpRoot(env, home));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
};

/**
 * `<suite>-<runId>`, the one directory a run owns. The run id is the start time in base 36 so runs sort by age; a
 * suffix is added only when that millisecond is already taken, which keeps a concurrent run's directory out of reach.
 */
export const openRun = (
  suite: string,
  opts: { root?: string; env?: NodeJS.ProcessEnv; home?: string; now?: number } = {},
): string => {
  const root = opts.root ?? testTmpRoot(opts.env ?? process.env, opts.home ?? homedir());
  mkdirSync(root, { recursive: true });
  const id = (opts.now ?? Date.now()).toString(36);
  for (let n = 0; n < 100; n += 1) {
    const dir = join(root, `${suite}-${n === 0 ? id : `${id}-${n}`}`);
    try {
      mkdirSync(dir);
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  return join(root, `${suite}-${id}-${randomUUID().slice(0, 8)}`);
};

export type Sweep = { readonly removed: readonly string[]; readonly kept: number };
export type PruneOptions = {
  readonly dir: string;
  readonly now?: number;
  readonly olderThanMs?: number;
  /** Lists what would go and removes nothing: the safe way to look at a root before a sweep. */
  readonly dryRun?: boolean;
  /** Which entries this sweep owns; the default claims every entry, which is right for a root only tests write. */
  readonly names?: (name: string) => boolean;
};

export const pruneDir = ({
  dir,
  now = Date.now(),
  olderThanMs = DEFAULT_AGE_MS,
  dryRun = false,
  names = () => true,
}: PruneOptions): Sweep => {
  const removed: string[] = [];
  let kept = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { removed, kept }; // a root no run has created yet
  }
  for (const name of entries) {
    if (!names(name)) continue;
    const path = join(dir, name);
    let mtimeMs: number;
    try {
      mtimeMs = lstatSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (!(now - mtimeMs >= olderThanMs)) {
      kept += 1;
      continue;
    }
    if (dryRun) {
      removed.push(name);
      continue;
    }
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
      removed.push(name);
    } catch {
      kept += 1;
    }
  }
  return { removed, kept };
};

/** The names a run of this suite leaves in the OS temp dir: `dori-*`, `omo-stats-*`, and Bun's `*.bun-chrome` profile. */
export const osTempName = (name: string): boolean =>
  name.startsWith("dori-") || name.startsWith("omo-stats-") || name.includes("bun-chrome");

/** `1d`, `12h`, `30m`, `45s`, or a bare number of hours (the older `prune:temp` form). */
export const parseAge = (text: string): number => {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(text.trim());
  if (m === null) throw new Error(`--older-than needs a span such as 1d, 12h or 30m, or hours as a bare number`);
  return Math.round(Number(m[1]) * (UNIT_MS[m[2] ?? "h"] ?? UNIT_MS["h"]!));
};
