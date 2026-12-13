// Which checkout the reviewer borrows node_modules from: the reviewed checkout's own, else the main checkout of the
// same repository, because a lane worktree never runs bun install and would otherwise make the reviewer install.

import { existsSync, lstatSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The link a sandbox got: where it came from, or absent when the project has no dependencies to lend. */
export type NodeModulesLink = { readonly state: "linked" | "absent"; readonly from?: string };

const packageName = (dir: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const name = parsed !== null && typeof parsed === "object" ? (parsed as { name?: unknown }).name : undefined;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
};

/** A linked worktree's `.git` names its git dir under the main checkout: `<main>/.git/worktrees/<name>`. */
function mainCheckout(projectDir: string): string | undefined {
  try {
    if (!lstatSync(join(projectDir, ".git")).isFile()) return undefined;
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(projectDir, ".git"), "utf8"))?.[1];
    if (gitdir === undefined) return undefined;
    // The worktree's private git dir -> `.git` -> the main checkout, whose node_modules a lane can borrow.
    const main = resolve(dirname(resolve(projectDir, gitdir)), "..", "..");
    return existsSync(join(main, ".git")) ? main : undefined;
  } catch {
    return undefined;
  }
}

/** The checkout holding installed dependencies for the project: its own, else the main checkout behind a worktree. */
export function nodeModulesSource(projectDir: string | undefined): string | undefined {
  if (projectDir === undefined) return undefined;
  if (existsSync(join(projectDir, "node_modules"))) return projectDir;
  const main = mainCheckout(projectDir);
  return main !== undefined && existsSync(join(main, "node_modules")) ? main : undefined;
}

/** Link, never copy, the project's dependencies: a junction on win32 needs no privilege, a symlink elsewhere. */
export function linkNodeModules(checkout: string, projectDir: string | undefined): NodeModulesLink {
  const from = nodeModulesSource(projectDir);
  if (from === undefined) return { state: "absent" };
  const ours = packageName(from);
  const theirs = packageName(checkout);
  // A different project's dependencies would only mislead the reviewer; a PR that renames the package gets bun install.
  if (ours !== undefined && theirs !== undefined && ours !== theirs) return { state: "absent" };
  try {
    symlinkSync(
      join(from, "node_modules"),
      join(checkout, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    return { state: "linked", from };
  } catch {
    return { state: "absent" };
  }
}
