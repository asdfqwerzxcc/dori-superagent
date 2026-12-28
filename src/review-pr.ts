// The built-in PR reviewer: one fresh non-interactive reviewer pinned to the PR head, its verdict written as a
// receipt. Kept out of the merge gate so the gate stays a rule module and this stays the process that feeds it.

import { gh, headSha, parsePr } from "./gate.ts";
import type { Deps } from "./harness.ts";
import { runFreshReview } from "./review-engine.ts";
import { saveReviewReceiptText } from "./review-pr-receipt.ts";
import type { ReviewOptions } from "./review-pr-support.ts";
import { recordStoppedReview, ReviewTimeoutError } from "./review-stopped.ts";
import { summarizeReview } from "./review-text.ts";
import { CEILING_VARS } from "./worker-limits.ts";

export { ReviewTimeoutError };
export type { ReviewOptions, ReviewOutput } from "./review-pr-support.ts";

/** Runs a fresh, non-interactive reviewer session pinned to the PR head and records its verdict as a receipt. */
export async function review(
  d: Deps,
  prId: string,
  model?: string,
  opts: ReviewOptions = {},
): Promise<{ verdict: "CLEAR" | "BLOCK"; sha: string }> {
  const pr = parsePr(prId);
  const sha = await headSha(d, pr);
  return runFreshReview(
    d,
    {
      lockKey: pr.id,
      sha,
      lockRefusal: `a review or merge is already in progress at head ${sha.slice(0, 12)}`,
      label: `review ${pr.id} at ${sha.slice(0, 12)}`,
      outputId: pr.id,
      ...(model === undefined ? {} : { model }),
      onLocked: () => d.store.clearReceipt(pr.id, sha),
      ...(opts.onHead === undefined ? {} : { onHead: opts.onHead }),
      prepare: async () => {
        const view = JSON.parse(
          await gh(d, ["pr", "view", String(pr.number), "--repo", pr.repo, "--json", "title,body,headRefName"]),
        );
        const diff = await gh(d, ["pr", "diff", String(pr.number), "--repo", pr.repo]);
        const title = `${String(view.title ?? "")}\n\n${String(view.body ?? "")}`.trim();
        return {
          promptFile: "review.md",
          vars: { pr: pr.id, repo: pr.repo, number: String(pr.number), sha, title, diff, ...CEILING_VARS },
          sandbox: { repo: pr.repo, number: pr.number, pr: title, diff, projectDir: process.cwd() },
        };
      },
      onStopped: (info) => recordStoppedReview(d, pr.id, sha, info.modelLabel, info.name, info.out, info.diagnostic),
      onResult: (result) => {
        saveReviewReceiptText(d, pr.id, sha, result.output);
        d.store.saveReceipt({
          pr: pr.id,
          sha,
          verdict: result.verdict,
          model: result.model,
          at: d.now(),
          summary: summarizeReview(result.output),
        });
        d.usage.record({ name: "dori.review_completed", verdict: result.verdict });
        return { verdict: result.verdict, sha };
      },
    },
    opts,
  );
}
