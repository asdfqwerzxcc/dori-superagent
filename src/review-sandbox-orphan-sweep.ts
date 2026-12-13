import { rmSync } from "node:fs";
import { readOrphans, recordConsumed } from "./review-sandbox-orphans.ts";
import type { ReviewSandboxCleanupOptions } from "./review-sandbox.ts";

const removeDirectory = (dir: string, opts: ReviewSandboxCleanupOptions): boolean => {
  try {
    (opts.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true })))(dir);
    return true;
  } catch {
    return false;
  }
};

export function sweepReviewSandboxOrphans(
  root: string,
  opts: ReviewSandboxCleanupOptions = {},
): { readonly attempted: number; readonly removed: number; readonly remaining: number } {
  const records = readOrphans(root);
  let removed = 0;
  for (const record of records) {
    if (record.id === undefined) continue;
    if (removeDirectory(record.path, opts)) {
      removed++;
      recordConsumed(root, record);
    }
  }
  const remaining = records.length - removed;
  return { attempted: records.length, removed, remaining };
}
