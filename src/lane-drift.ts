import type { Deps } from "./harness.ts";
import type { Lane } from "./store-types.ts";

/**
 * Discards a worktree whose only changes are tracked whitespace drift (a formatter's indentation) so a close can
 * proceed; false leaves any other change, untracked file or failed reset for the caller to refuse.
 */
export async function discardWhitespaceOnlyDrift(d: Deps, lane: Lane, path: string, dirty: string): Promise<boolean> {
  const files = dirty.split(/\r?\n/);
  if (!files.every((line) => line[1] === "M" && (line[0] === " " || line[0] === "M"))) return false;
  const diff = await d.exec("git", ["-C", path, "diff", "-w", "HEAD", "--"]);
  if (diff.code !== 0 || diff.stdout.trim() !== "") return false;
  process.stderr.write(
    `dori: lane ${lane.key}: worktree changes are whitespace-only; discarding them before close:\n${dirty}\n`,
  );
  return (await d.exec("git", ["-C", path, "reset", "--hard", "HEAD"])).code === 0;
}
