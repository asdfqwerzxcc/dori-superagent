// Harvesting a session reviewer's verdict: the file the prompt tells it to write is the only thing duty trusts, so the
// receipt and the job row follow from it with no lead in the loop. An absent or unreadable verdict is never CLEAR.

import { readFileSync } from "node:fs";
import { attest, headSha, parsePr } from "./gate.ts";
import type { Deps } from "./harness.ts";
import { attestLane } from "./lane-attest.ts";
import { firstLine, type ReviewRunJob } from "./review-run.ts";

/** The receipt evidence a harvested verdict cites, relative to the store root, or why there is none to cite. */
export const verdictEvidence = (job: string): string => `state/reviews/${job}.verdict`;

/** The one verdict line a reviewer wrote, or undefined when it wrote none (absent, empty, or not a verdict). */
export function readVerdictLine(path: string): "CLEAR" | "BLOCK" | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:\*\*|__)?\s*VERDICT:\s*(CLEAR|BLOCK)\b/i.exec(line);
    if (m) return m[1]!.toUpperCase() as "CLEAR" | "BLOCK";
  }
  return undefined;
}

/** A harvested receipt, or the reason this review's verdict could not become one. Never silently skipped. */
export type Harvest =
  | { readonly verdict: "CLEAR" | "BLOCK"; readonly lane?: string }
  | { readonly failure: string };

/**
 * The receipt a session reviewer's own verdict file earns. A lane review attests the lane (its saved diff is what the
 * patch-id binds to); a PR review attests the PR, and only when its head is still the reviewed commit, so a stale
 * verdict can never clear a new one. Every refusal names its reason: a row that stays `running` next to a written
 * verdict is the failure this exists to make traceable.
 */
export async function harvestSessionVerdict(d: Deps, job: ReviewRunJob): Promise<Harvest | undefined> {
  if (job.verdictPath === undefined) return undefined;
  const verdict = readVerdictLine(job.verdictPath);
  if (verdict === undefined) return undefined;
  const evidence = [verdictEvidence(job.job)];
  if (job.sha === undefined)
    return { failure: `a verdict is written but the job row records no reviewed commit, so no receipt can name one` };
  const reviewer = `reviewer session ${job.session ?? job.job}`;
  try {
    if (job.lane !== undefined) {
      const r = await attestLane(d, job.lane, { verdict, reviewer, evidence });
      return { verdict: r.verdict, lane: job.lane };
    }
    const head = await headSha(d, parsePr(job.pr));
    if (head !== job.sha)
      return { failure: `the reviewed commit ${job.sha.slice(0, 12)} is no longer the head (${head.slice(0, 12)})` };
    await attest(d, job.pr, { verdict, reviewer, evidence });
    return { verdict };
  } catch (e) {
    return { failure: `cannot record the verdict from ${verdictEvidence(job.job)}: ${firstLine(e)}` };
  }
}
