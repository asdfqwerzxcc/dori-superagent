import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  fallbackFiles,
  readOrphanFile,
  readOrphans,
  writeOrphans,
  type OrphanSandbox,
  withLock,
} from "./review-sandbox-orphans.ts";
import type { ReviewSandboxCleanupOptions } from "./review-sandbox.ts";

const removeDirectory = (dir: string, opts: ReviewSandboxCleanupOptions): { removed: boolean; error?: string } => {
  try {
    (opts.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true })))(dir);
    return { removed: true };
  } catch (e) {
    return { removed: false, error: e instanceof Error ? e.message : String(e) };
  }
};

export function sweepReviewSandboxOrphans(
  root: string,
  opts: ReviewSandboxCleanupOptions = {},
): { readonly attempted: number; readonly removed: number; readonly remaining: number } {
  const sweep = (records: readonly OrphanSandbox[]) => {
    const remaining: OrphanSandbox[] = [];
    let removed = 0;
    for (const record of records) {
      const result = removeDirectory(record.path, opts);
      if (result.removed) removed++;
      else remaining.push({ ...record, error: result.error ?? record.error, at: (opts.now ?? Date.now)() });
    }
    return { removed, remaining };
  };
  try {
    return withLock(
      root,
      () => {
        const records = readOrphans(root);
        const result = sweep(records);
        writeOrphans(root, result.remaining);
        return { attempted: records.length, removed: result.removed, remaining: result.remaining.length };
      },
      opts,
    );
  } catch {
    const primary = readOrphanFile(join(root, "state", "reviews", "orphan-sandboxes.txt"));
    const fallback = fallbackFiles(root).map((path) => ({ path, records: readOrphanFile(path) }));
    const records = [...primary, ...fallback.flatMap((file) => file.records)];
    const primaryResult = sweep(primary);
    let removed = primaryResult.removed;
    let remainingFallback = 0;
    for (const file of fallback) {
      const result = sweep(file.records);
      removed += result.removed;
      remainingFallback += result.remaining.length;
      if (result.remaining.length === 0) rmSync(file.path, { force: true });
      else
        writeFileSync(file.path, `${result.remaining.map((record) => JSON.stringify(record)).join("\n")}\n`, {
          mode: 0o600,
        });
    }
    return {
      attempted: records.length,
      removed,
      remaining: primaryResult.remaining.length + remainingFallback,
    };
  }
}
