import { readdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { activeJobs } from "./review-run.ts";
import { liveSandboxes } from "./review-sandbox-live.ts";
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

/** `<owner>__<repo>_<n>-`: the name `reviewSandbox` gives a directory, so a live job can claim its own sandbox. */
const sandboxPrefix = (pr: string): string | undefined => {
  const m = /^(.+)\/([^/#]+)#(\d+)$/.exec(pr);
  return m === null ? undefined : `${m[1]}__${m[2]}_${m[3]}-`;
};

/**
 * Sandbox directories that no orphan record and no live review job claims: a cleanup that never got recorded, so the
 * journal reports 0 while the disk holds the evidence. Removal is the caller's decision.
 */
export function unrecordedSandboxes(root: string): string[] {
  const recorded = new Set(readOrphans(root).map((record) => resolve(record.path)));
  const live = liveSandboxes(root);
  const active = activeJobs(root).flatMap((job) => {
    const prefix = sandboxPrefix(job.pr);
    return prefix === undefined ? [] : [prefix];
  });
  const parent = join(root, "review-sandbox");
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(parent, entry.name))
      .filter(
        (dir) =>
          !recorded.has(resolve(dir)) && !live.has(dir) && !active.some((prefix) => basename(dir).startsWith(prefix)),
      )
      .sort();
  } catch {
    return [];
  }
}

export function sweepReviewSandboxOrphans(
  root: string,
  opts: ReviewSandboxCleanupOptions & { readonly dryRun?: boolean } = {},
): { readonly attempted: number; readonly removed: number; readonly remaining: number } {
  const records = readOrphans(root);
  let removed = 0;
  for (const record of records) {
    if (record.id === undefined) continue;
    if (opts.dryRun === true) continue;
    if (removeDirectory(record.path, opts)) {
      removed++;
      recordConsumed(root, record);
    }
  }
  const remaining = records.length - removed;
  return { attempted: records.length, removed, remaining };
}
