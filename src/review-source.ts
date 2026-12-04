// Which diff and contract a lane PR is reviewed from: the saved lane diff and the lane's brief, the artifacts `--attest`
// binds. Kept apart from the reviewer run so the merge gate and the reviewer read the same saved files.

import { readFileSync } from "node:fs";
import type { Deps } from "./harness.ts";
import { laneRepo } from "./lane-repo.ts";
import { savedDiffBase } from "./lane-review-binding.ts";
import { capBrief, laneContract } from "./review-text.ts";

const LANE_BRANCH_RE = /^lane\/([a-z][a-z0-9-]{1,40})$/;

export type LaneReview = {
  readonly key: string;
  readonly base: string;
  readonly brief: string;
  readonly diff: string;
  readonly diffPath: string;
  readonly checkout: string;
};

/**
 * A lane PR is reviewed from the saved lane diff and the lane's brief instead of the server-rendered PR diff. A PR that
 * is not a lane branch, or whose head has no saved diff, returns undefined and is reviewed as an ordinary PR.
 */
export async function laneReview(d: Deps, view: Record<string, unknown>, sha: string): Promise<LaneReview | undefined> {
  const key = LANE_BRANCH_RE.exec(String(view["headRefName"] ?? ""))?.[1];
  if (key === undefined) return undefined;
  const lane = d.store.lane(key);
  if (lane === undefined) return undefined;
  const diffPath = d.store.laneDiffPath(key, sha);
  let diff: string;
  try {
    diff = readFileSync(diffPath, "utf8");
  } catch {
    return undefined;
  }
  let brief: string;
  try {
    brief = readFileSync(lane.brief, "utf8").trim();
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`lane ${key}: cannot read its brief at ${lane.brief} (${why}); the reviewer needs the contract`);
  }
  const repo = laneRepo(lane);
  const base = (await savedDiffBase(d, lane, repo, sha)) ?? "unknown";
  return { key, base, brief: capBrief(laneContract(brief)), diff, diffPath, checkout: repo };
}
