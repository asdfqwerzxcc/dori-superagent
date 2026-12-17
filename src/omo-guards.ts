import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const AGENT_DIR_ENV = ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"] as const;

export const contains = (parent: string, child: string): boolean => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

export const isSame = (a: string, b: string): boolean => relative(resolve(a), resolve(b)) === "";

const canonical = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

export const canonicalPath = canonical;

/** The home directory omo resolves from the environment: HOME ?? USERPROFILE ?? process.cwd(). */
export const envHome = (env: NodeJS.ProcessEnv = process.env): string => {
  const raw = env["HOME"] ?? env["USERPROFILE"] ?? process.cwd();
  return canonical(raw);
};

/** omo's two project-walk boundaries: the env home and os.homedir(), canonicalized. */
export const homeBoundaries = (env: NodeJS.ProcessEnv = process.env, osHome: string = homedir()): readonly string[] => {
  const envDir = envHome(env);
  const osDir = canonical(osHome);
  return isSame(envDir, osDir) ? [envDir] : [envDir, osDir];
};

/** True for either home boundary, their ancestors, and omo's user/global config directories. */
export const protectedRoot = (root: string): boolean => {
  const target = canonical(root);
  const homes = homeBoundaries();
  if (homes.some((home) => contains(target, home))) return true;
  const globalDirs = homes.map((home) => join(home, ".omo"));
  for (const key of AGENT_DIR_ENV) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value !== "") globalDirs.push(value);
  }
  return globalDirs.some((dir) => {
    const global = canonical(dir);
    return contains(global, target) || contains(target, global);
  });
};

type GitRun = { readonly status: number | undefined; readonly stdout: string };

const gitRun = (cwd: string, args: readonly string[]): GitRun => {
  try {
    const result = spawnSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    return { status: result.status ?? undefined, stdout: result.stdout ?? "" };
  } catch {
    return { status: undefined, stdout: "" };
  }
};

/** The nearest ancestor holding a `.git` entry, i.e. the top of this git work tree, or undefined outside git. */
export const gitWorktreeTop = (root: string): string | undefined => {
  let dir = resolve(root);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
};

/**
 * Project checkouts may only be written where git ignores the file. Fails closed on any git error: a path is writable
 * only when git positively proves it is untracked and check-ignore exits 0.
 */
export const gitSafeToWrite = (root: string, path: string): boolean => {
  if (gitWorktreeTop(root) === undefined) return true;
  const rev = gitRun(root, ["rev-parse", "--is-inside-work-tree"]);
  if (rev.status !== 0 || rev.stdout.trim() !== "true") return false;
  const rel = relative(resolve(root), resolve(path));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  const tracked = gitRun(root, ["ls-files", "--error-unmatch", "--", rel]);
  if (tracked.status !== 1) return false;
  return gitRun(root, ["check-ignore", "-q", "--", rel]).status === 0;
};
