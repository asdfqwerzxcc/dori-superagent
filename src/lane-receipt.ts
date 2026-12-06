// The lane receipt: one reviewer's verdict bound to the saved diff it rested on. `--attest` calls it by hand, and the
// supervisor calls it when a review session ends, so both write the same schema and the same refusals.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { lanePatch, pickLaneReceipt, type LanePatch } from "./lane-patch.ts";
import { reviewBinding } from "./lane-review-binding.ts";
import { laneReviewTarget } from "./lane-review-target.ts";
import { Refusal } from "./refusal.ts";
import type { LaneReceipt } from "./store-types.ts";

export type LaneAttestOptions = {
  readonly verdict: "CLEAR" | "BLOCK";
  readonly reviewer: string;
  readonly summary?: string | undefined;
  readonly evidence: readonly string[];
};

export type LaneAttest = { readonly verdict: "CLEAR" | "BLOCK"; readonly tip: string; readonly kept: boolean };

export type LaneDiff = { readonly tip: string; readonly base: string; readonly patch: LanePatch };

/**
 * Saves the lane's current `base..tip` diff to `lane-reviews/lane_<key>@<tip>.diff`: the artifact a reviewer reads and
 * the one `--attest` binds its verdict to. A checkout whose diff git cannot produce is a refusal, not an empty review.
 */
export async function saveLaneDiff(d: Deps, key: string): Promise<LaneDiff> {
  const { repo, tip, base } = await laneReviewTarget(d, key);
  const patch = await lanePatch(d, repo, base, tip);
  if (patch.kind === "failed")
    throw new Refusal(
      `lane ${key} at ${tip.slice(0, 12)}: cannot inspect ${base.slice(0, 12)}..${tip.slice(0, 12)} in ` +
        `${patch.repo} (${patch.why}); nothing was saved. Fix the checkout, then run dori review --lane ${key} again`,
    );
  if (patch.kind === "unsupported-verbatim")
    throw new Refusal(
      `lane ${key}: this git does not support git patch-id --verbatim (${patch.why}); upgrade git so a ` +
        `whitespace-only change cannot reuse a receipt; nothing was saved`,
    );
  if (patch.kind === "empty")
    throw new Refusal(
      `lane ${key}: ${base.slice(0, 12)}..${tip.slice(0, 12)} has no net changes; there is nothing to review. ` +
        `Add a change and review again, or close it: dori done --drop ${key} --reason <text>`,
    );
  const diffPath = d.store.laneDiffPath(key, tip);
  mkdirSync(join(diffPath, ".."), { recursive: true });
  writeFileSync(diffPath, patch.diff);
  writeFileSync(basePathOf(diffPath), `${base}\n`);
  return { tip, base, patch };
}

export const basePathOf = (diffPath: string): string => `${diffPath}.base`;

/**
 * Records a reviewer's verdict as the lane receipt at the lane's current tip. The verdict must rest on a saved review
 * diff whose patch ids equal the current `base..tip` in both the stable and whitespace-sensitive forms, so a lane that
 * moved after the review - even only in whitespace - is refused rather than attested. BLOCK wins for one patch, even
 * over an exact-tip CLEAR.
 */
export async function attestLane(d: Deps, key: string, opts: LaneAttestOptions): Promise<LaneAttest> {
  if (opts.evidence.length === 0)
    throw new Refusal("--attest needs at least one --evidence link (task id, path or url)");
  const { lane, repo, tip, base } = await laneReviewTarget(d, key);
  const patch = await lanePatch(d, repo, base, tip);
  if (patch.kind === "failed")
    throw new Refusal(
      `lane ${key}: cannot inspect ${base.slice(0, 12)}..${tip.slice(0, 12)} in ${patch.repo} (${patch.why}); the ` +
        `lane is not attested. Check the checkout, run dori review --lane ${key} again, then attest`,
    );
  if (patch.kind === "unsupported-verbatim")
    throw new Refusal(
      `lane ${key}: this git does not support git patch-id --verbatim (${patch.why}); upgrade git so a whitespace-only ` +
        `change cannot reuse a receipt; the lane is not attested`,
    );
  if (patch.kind === "empty")
    throw new Refusal(
      `lane ${key} at ${tip.slice(0, 12)}: base..tip is empty or net-zero, so there is nothing to review and no ` +
        `patch-id to bind; the lane is not attested. Close it with dori done --drop ${key} --reason <text> or add a ` +
        `change and review again`,
    );
  const ids = patch.ids;
  const binding = await reviewBinding(d, lane, repo, tip, base, ids);
  if (!binding.ok) {
    const saved = binding.tips.length === 0 ? "none" : binding.tips.map((t) => t.slice(0, 12)).join(", ");
    const why =
      binding.reason === "no-review"
        ? `no reviewed diff is saved for lane ${key}`
        : binding.reason === "whitespace-only"
          ? `the saved review diff differs from the current base..tip only in whitespace`
          : binding.reason === "tampered-diff"
            ? `the saved review diff at ${tip.slice(0, 12)} is not the diff git produces for its range`
            : binding.reason === "unverified-diff"
              ? `the saved review diff cannot be verified against git: no request or receipt records its base, or ` +
                `git cannot reproduce that range`
              : binding.reason === "unsupported-verbatim"
                ? `this git does not support git patch-id --verbatim`
                : `no saved review diff matches the current base..tip (saved: ${saved})`;
    throw new Refusal(
      `lane ${key} at ${tip.slice(0, 12)}: ${why}; the lane changed after the review or was never reviewed. ` +
        `Run dori review --lane ${key} to review the current diff, then attest`,
    );
  }
  const existing = pickLaneReceipt(d.store.receipts.laneReceipts(key), tip, ids.patchId, ids.contentId);
  const kept = existing?.verdict === "BLOCK" && opts.verdict === "CLEAR";
  const verdict = kept ? "BLOCK" : opts.verdict;
  if (!kept) {
    d.store.saveLaneReceipt({
      lane: lane.key,
      verdict,
      base,
      tip,
      patchId: ids.patchId,
      contentId: ids.contentId,
      reviewedTip: binding.reviewedTip,
      ...(binding.reviewedTip === tip ? {} : { reviewedBase: binding.reviewedBase }),
      brief: lane.brief,
      reviewer: opts.reviewer,
      at: d.now(),
      summary: [opts.summary ?? "", ...opts.evidence].filter(Boolean).join("\n"),
      evidence: [...opts.evidence],
    });
  }
  const current = d.store.lane(lane.key);
  if (current !== undefined) {
    current.tipSha = tip;
    d.store.saveLane(current);
  }
  d.usage.record({ name: "dori.review_completed", verdict });
  return { verdict, tip, kept };
}

export type FailureVerdict = "reviewer_timeout" | "reviewer_dead";

/**
 * The receipt a review that never printed a verdict leaves: a failure verdict at the reviewed diff, so the lane gate
 * refuses it exactly as it refuses BLOCK. It carries the last screen row as its evidence and writes no CLEAR anywhere.
 */
export async function recordFailedReview(
  d: Deps,
  key: string,
  opts: { readonly verdict: FailureVerdict; readonly detail: string; readonly evidence: readonly string[] },
): Promise<LaneReceipt> {
  const { lane, repo, tip, base } = await laneReviewTarget(d, key);
  const patch = await lanePatch(d, repo, base, tip);
  const receipt: LaneReceipt = {
    lane: lane.key,
    verdict: opts.verdict,
    base,
    tip,
    ...(patch.kind === "ok" ? { patchId: patch.ids.patchId, contentId: patch.ids.contentId } : {}),
    brief: lane.brief,
    reviewer: "review-session",
    at: d.now(),
    summary: [opts.detail, ...opts.evidence].filter(Boolean).join("\n"),
    evidence: [...opts.evidence],
  };
  d.store.saveLaneReceipt(receipt);
  d.usage.record({ name: "dori.review_completed", verdict: "BLOCK" });
  return receipt;
}
