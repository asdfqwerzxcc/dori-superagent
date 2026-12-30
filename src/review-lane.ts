// The single-command lane review: one fresh reviewer pinned to the lane base..tip, and the lane receipt written by
// the same command with both patch identities so whitespace changes cannot reuse a rebased receipt.

import { readFileSync, writeFileSync } from "node:fs";
import type { Deps } from "./harness.ts";
import { lanePatch, pickLaneReceipt, type PatchIds } from "./lane-patch.ts";
import { laneReviewTarget } from "./lane-review-target.ts";
import { Refusal } from "./refusal.ts";
import { runFreshReview } from "./review-engine.ts";
import { saveReviewReceiptText } from "./review-pr-receipt.ts";
import type { ReviewOptions } from "./review-pr-support.ts";
import { stopSummary } from "./review-stopped.ts";
import { capBrief, laneContract, summarizeReview } from "./review-text.ts";
import { CEILING_VARS } from "./worker-limits.ts";

export type LaneReview = { readonly verdict: "CLEAR" | "BLOCK"; readonly tip: string; readonly kept: boolean };

function readBrief(path: string, key: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`lane ${key}: cannot read its brief at ${path} (${why}); the reviewer needs the contract`);
  }
}

type LaneRecheck =
  { readonly kind: "same" } | { readonly kind: "moved"; readonly tip: string } | { readonly kind: "changed" };

/** Re-reads the lane's tip, base and patch ids: did the reviewed work stay what the reviewer saw? */
async function laneRecheck(
  d: Deps,
  key: string,
  repo: string,
  tip: string,
  base: string,
  ids: PatchIds,
): Promise<LaneRecheck> {
  const current = await laneReviewTarget(d, key);
  if (current.tip !== tip || current.base !== base) return { kind: "moved", tip: current.tip };
  const fresh = await lanePatch(d, repo, base, tip);
  return fresh.kind === "ok" && fresh.ids.patchId === ids.patchId && fresh.ids.contentId === ids.contentId
    ? { kind: "same" }
    : { kind: "changed" };
}

/** Runs one fresh reviewer at the lane base..tip and writes the lane receipt itself; a stale tip writes none. */
export async function reviewLane(d: Deps, key: string, model?: string, opts: ReviewOptions = {}): Promise<LaneReview> {
  const { lane, repo, tip, base } = await laneReviewTarget(d, key);
  const patch = await lanePatch(d, repo, base, tip);
  if (patch.kind === "failed")
    throw new Refusal(
      `lane ${key}: cannot inspect ${base.slice(0, 12)}..${tip.slice(0, 12)} in ${patch.repo} (${patch.why}); ` +
        `the lane is not reviewed. Check the checkout, then run dori review ${key} again`,
    );
  if (patch.kind === "unsupported-verbatim")
    throw new Refusal(
      `lane ${key}: this git does not support git patch-id --verbatim (${patch.why}); upgrade git so a ` +
        `whitespace-only change cannot reuse a receipt; the lane is not reviewed`,
    );
  if (patch.kind === "empty")
    throw new Refusal(
      `lane ${key} at ${tip.slice(0, 12)}: base..tip is empty or net-zero, so there is nothing to review and no ` +
        `patch-id to bind; close it with dori done --drop ${key} --reason <text> or add a change and review again`,
    );
  const ids = patch.ids;
  const diffPath = d.store.laneDiffPath(lane.key, tip);
  const briefText = capBrief(laneContract(readBrief(lane.brief, key)));
  const touchLaneTip = (): void => {
    const live = d.store.lane(lane.key);
    if (live !== undefined) {
      live.tipSha = tip;
      d.store.saveLane(live);
    }
  };
  return runFreshReview<LaneReview>(
    d,
    {
      lockKey: `lane_${lane.key}`,
      sha: tip,
      lockRefusal: `a review is already in progress for lane ${lane.key} at tip ${tip.slice(0, 12)}`,
      label: `review lane ${lane.key} at ${tip.slice(0, 12)}`,
      outputId: `lane_${lane.key}`,
      ...(model === undefined ? {} : { model }),
      onLocked: () => {
        d.store.clearLaneClears(lane.key, tip, ids);
        writeFileSync(diffPath, patch.diff);
      },
      prepare: () => ({
        promptFile: "review-lane.md",
        vars: { key: lane.key, base, tip, sha: tip, brief: briefText, diff: patch.diff, diffPath, ...CEILING_VARS },
        checkout: repo,
        sandbox: {
          repo: lane.key,
          name: `lane_${lane.key}`,
          pr: briefText,
          diff: patch.diff,
          projectDir: repo,
          source: repo,
          cacheKey: lane.repo ?? repo,
        },
      }),
      onStopped: async (info) => {
        if (!info.out.spawned) return;
        let state: LaneRecheck;
        try {
          state = await laneRecheck(d, lane.key, repo, tip, base, ids);
        } catch {
          return;
        }
        if (state.kind !== "same") return;
        saveReviewReceiptText(d, `lane_${lane.key}`, tip, info.out.stdout);
        d.store.saveLaneReceipt({
          lane: lane.key,
          verdict: "BLOCK",
          base,
          tip,
          patchId: ids.patchId,
          contentId: ids.contentId,
          reviewedTip: tip,
          brief: lane.brief,
          reviewer: info.modelLabel,
          at: d.now(),
          summary: stopSummary(info.name, info.out, info.diagnostic),
        });
        touchLaneTip();
        d.usage.record({ name: "dori.review_completed", verdict: "BLOCK" });
      },
      onResult: async (result) => {
        const state = await laneRecheck(d, lane.key, repo, tip, base, ids);
        if (state.kind === "moved")
          throw new Refusal(
            `lane ${key} moved during review (reviewed ${tip.slice(0, 12)}, now ${state.tip.slice(0, 12)}); ` +
              `no receipt written; run dori review ${key} again`,
          );
        if (state.kind === "changed")
          throw new Refusal(
            `lane ${key} at ${tip.slice(0, 12)} changed while under review; no receipt written; run dori review ${key} again`,
          );
        const existing = pickLaneReceipt(d.store.receipts.laneReceipts(lane.key), tip, ids.patchId, ids.contentId);
        const kept = existing?.verdict === "BLOCK" && result.verdict === "CLEAR";
        const verdict = kept ? "BLOCK" : result.verdict;
        if (!kept) {
          saveReviewReceiptText(d, `lane_${lane.key}`, tip, result.output);
          d.store.saveLaneReceipt({
            lane: lane.key,
            verdict,
            base,
            tip,
            patchId: ids.patchId,
            contentId: ids.contentId,
            reviewedTip: tip,
            brief: lane.brief,
            reviewer: result.model,
            at: d.now(),
            summary: summarizeReview(result.output),
          });
        }
        touchLaneTip();
        d.usage.record({ name: "dori.review_completed", verdict });
        return { verdict, tip, kept };
      },
    },
    opts,
  );
}
