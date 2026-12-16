import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const AGENT_DIR_ENV = ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"] as const;

export const contains = (parent: string, child: string): boolean => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export const isSame = (a: string, b: string): boolean => relative(resolve(a), resolve(b)) === "";

const canonical = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** True for $HOME, any ancestor of $HOME, and omo's user/global config directories. */
export const protectedRoot = (root: string): boolean => {
  const target = canonical(root);
  const home = canonical(homedir());
  if (contains(target, home)) return true;
  const globalDirs = [join(home, ".omo")];
  for (const key of AGENT_DIR_ENV) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value !== "") globalDirs.push(value);
  }
  return globalDirs.some((dir) => {
    const global = canonical(dir);
    return contains(global, target) || contains(target, global);
  });
};

const gitStatus = (cwd: string, args: readonly string[]): number | undefined => {
  try {
    return spawnSync("git", ["-C", cwd, ...args], { stdio: "ignore", windowsHide: true }).status ?? undefined;
  } catch {
    return undefined;
  }
};

const hasGitAncestor = (root: string): boolean => {
  let dir = resolve(root);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
};

/** Project checkouts may only be written where git ignores the file; tracked or unignored files stay untouched. */
export const gitSafeToWrite = (root: string, path: string): boolean => {
  if (!hasGitAncestor(root)) return true;
  if (gitStatus(root, ["rev-parse", "--is-inside-work-tree"]) !== 0) return true;
  const rel = relative(resolve(root), resolve(path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  if (gitStatus(root, ["ls-files", "--error-unmatch", "--", rel]) === 0) return false;
  return gitStatus(root, ["check-ignore", "-q", "--", rel]) === 0;
};
