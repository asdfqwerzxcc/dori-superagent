import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeJson } from "./json-file.ts";
import { hasEnabledFormatOnMutation, setFormatOnMutationOff } from "./omo-jsonc.ts";
import { contains, gitSafeToWrite, gitWorktreeTop, isSame, protectedRoot } from "./omo-guards.ts";
import { Refusal } from "./refusal.ts";

const CONFIG_NAMES = ["omo.jsonc", "omo.json"] as const;

const lstatOf = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

const isRegularFile = (path: string): boolean => {
  const st = lstatOf(path);
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
};

const projectDir = (root: string): string | undefined => {
  try {
    if (!statSync(root).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const dir = join(root, ".omo");
  const stat = lstatOf(dir);
  if (stat !== undefined && (stat.isSymbolicLink() || !stat.isDirectory())) return undefined;
  return dir;
};

/** The project omo config under `root` omo reads; symlinked `.omo` or config files are ignored, never replaced. */
export const omoProjectConfigPath = (root: string): string | undefined => {
  const dir = projectDir(root);
  if (dir === undefined) return undefined;
  for (const name of CONFIG_NAMES) {
    const path = join(dir, name);
    if (isRegularFile(path)) return path;
  }
  for (const name of ["omo.json", "omo.jsonc"] as const) {
    if (lstatOf(join(dir, name)) === undefined) return join(dir, name);
  }
  return undefined;
};

const existingOmoConfigPath = (root: string): string | undefined => {
  const dir = projectDir(root);
  if (dir === undefined) return undefined;
  for (const name of CONFIG_NAMES) {
    const path = join(dir, name);
    if (isRegularFile(path)) return path;
  }
  return undefined;
};

export type ConfigWriteOps = {
  readonly open: (path: string, flags: string, mode: number) => number;
  readonly write: (fd: number, text: string) => void;
  readonly chmod: (fd: number, mode: number) => void;
  readonly close: (fd: number) => void;
  readonly rename: (from: string, to: string) => void;
  readonly remove: (path: string) => void;
};

const DEFAULT_WRITE_OPS: ConfigWriteOps = {
  open: (path, flags, mode) => openSync(path, flags, mode),
  write: (fd, text) => writeFileSync(fd, text, "utf8"),
  chmod: (fd, mode) => fchmodSync(fd, mode),
  close: (fd) => closeSync(fd),
  rename: (from, to) => renameSync(from, to),
  remove: (path) => rmSync(path, { force: true }),
};

type EnsureStatus = "changed" | "settled" | "skipped";

function ensureConfig(root: string, ops: ConfigWriteOps): EnsureStatus {
  try {
    if (!statSync(root).isDirectory()) return "skipped";
  } catch {
    return "skipped";
  }
  if (protectedRoot(root)) return "skipped";
  const path = omoProjectConfigPath(root);
  if (path === undefined) return "skipped";
  if (!gitSafeToWrite(root, path)) return "skipped";
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, { formatOnMutation: { mode: "off" } });
    return "changed";
  }
  const source = readFileSync(path, "utf8");
  let updated: string | undefined;
  try {
    updated = setFormatOnMutationOff(source);
  } catch (e) {
    throw new Refusal(
      `cannot update ${path}: ${e instanceof Error ? e.message : String(e)}; ` +
        `set formatOnMutation.mode to "off" there or remove the file`,
    );
  }
  if (updated === undefined) return "settled";
  const mode = statSync(path).mode & 0o7777;
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = ops.open(tmp, "wx", mode);
    ops.write(fd, updated);
    try {
      ops.chmod(fd, mode);
    } catch {
      ops.close(fd);
      fd = undefined;
      return "skipped";
    }
    ops.close(fd);
    fd = undefined;
    ops.rename(tmp, path);
    return "changed";
  } catch (e) {
    throw new Refusal(`cannot replace ${path}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (fd !== undefined) {
      try {
        ops.close(fd);
      } catch {}
    }
    try {
      ops.remove(tmp);
    } catch {}
  }
}

/**
 * Turns omo's mutation-time autoformatter off for sessions whose cwd descends from `root`. The omo-senpi LSP hook
 * forwards formatting options that override biome.jsonc; setting `formatOnMutation.mode = "off"` stops it. Never
 * touches $HOME, global omo config, symlinked configs, or tracked/unignored project files.
 */
export function ensureNoMutationFormat(root: string, overrides: Partial<ConfigWriteOps> = {}): boolean {
  return ensureConfig(root, { ...DEFAULT_WRITE_OPS, ...overrides }) === "changed";
}

function refuseOverridingConfig(root: string): void {
  if (protectedRoot(root)) return;
  const path = existingOmoConfigPath(root);
  if (path === undefined) return;
  let enabled = false;
  try {
    enabled = hasEnabledFormatOnMutation(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Refusal(
      `cannot read omo config ${path}: ${e instanceof Error ? e.message : String(e)}; ` +
        `fix or remove the file before starting dori sessions`,
    );
  }
  if (enabled)
    throw new Refusal(
      `omo config ${path} enables formatOnMutation above mode "off" and would override dori's formatter-off config; ` +
        `set formatOnMutation.mode to "off" in ${path}, or make the file ignored/untracked so dori can update it`,
    );
}

/**
 * Ensures every local dori session's cwd sees the formatter off: `doriHome`, a worktrees root outside it, every nearer
 * project config on the way to the session cwd, and (outside those roots) the session cwd itself when git permits.
 * A tracked/unignored config that still overrides mode off refuses the operation instead of dirtying the checkout.
 * Remote `--on <machine>` lanes are not configured here: this only writes on this machine.
 */
export function ensureDoriOmoConfig(doriHome: string, worktrees: string | undefined, sessionCwd?: string): void {
  const ensured: string[] = [];
  const settle = (root: string): void => {
    if (ensureConfig(root, DEFAULT_WRITE_OPS) !== "skipped") ensured.push(resolve(root));
    refuseOverridingConfig(root);
  };
  settle(doriHome);
  if (worktrees !== undefined && !contains(doriHome, worktrees)) settle(worktrees);
  if (sessionCwd === undefined || protectedRoot(sessionCwd)) return;
  const covering = ensured.filter((root) => contains(root, sessionCwd));
  if (covering.length === 0) {
    settle(sessionCwd);
    const top = gitWorktreeTop(sessionCwd);
    if (top !== undefined) {
      let dir = dirname(resolve(sessionCwd));
      for (;;) {
        if (protectedRoot(dir) || !contains(top, dir)) break;
        if (existingOmoConfigPath(dir) !== undefined) settle(dir);
        if (isSame(dir, top)) break;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return;
  }
  let dir = resolve(sessionCwd);
  for (;;) {
    if (ensured.some((root) => isSame(root, dir))) break;
    if (!covering.some((root) => contains(root, dir))) break;
    if (existingOmoConfigPath(dir) !== undefined) settle(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}
