import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import type { Lane } from "./store-types.ts";

/**
 * Discards a worktree whose only change is a tracked worktree-only modification that `git diff -w` reads as empty,
 * and refuses every other state: staged work, untracked files, conflicts or a real change. The index is never
 * touched: the worktree is restored with `git checkout -- <path>`, never with a reset.
 */
export async function discardWhitespaceOnlyDrift(d: Deps, lane: Lane, path: string, dirty: string): Promise<void> {
  const files = dirty.split(/\r?\n/).filter((line) => line !== "");
  const staged = files.filter((line) => /^[MADRCU]/.test(line)).map((line) => line.slice(3));
  const refuse = (why = ""): never => {
    throw new Refusal(`lane ${lane.key} worktree has uncommitted changes; ${why}commit or drop them first:\n${dirty}`);
  };
  if (staged.length > 0) refuse(`staged change in ${staged.join(", ")}; `);
  if (!files.every((line) => line.startsWith(" M "))) refuse();
  const diff = await d.exec("git", ["-C", path, "diff", "-w", "HEAD", "--"]);
  if (diff.code !== 0 || diff.stdout.trim() !== "") refuse();
  const names = await d.exec("git", ["-C", path, "diff", "--name-only", "-z", "HEAD", "--"]);
  const paths = names.stdout.split("\0").filter((name) => name !== "");
  if (names.code !== 0 || paths.length === 0) refuse();
  process.stderr.write(
    `dori: lane ${lane.key}: worktree changes are whitespace-only; discarding them before close:\n${dirty}\n`,
  );
  const restore = await d.exec("git", ["-C", path, "checkout", "--", ...paths]);
  if (restore.code !== 0) refuse();
}
