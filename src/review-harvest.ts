// Harvesting a session reviewer's verdict: the file the prompt tells it to write is the only thing duty trusts, so the
// receipt and the job row follow from it with no lead in the loop. An absent or unreadable verdict is never CLEAR.

import { readFileSync } from "node:fs";
import type { Deps } from "./harness.ts";
import { attest, headSha, isPrId, parsePr } from "./gate.ts";
import { firstLine, type ReviewRunJob } from "./review-run.ts";

/** The receipt evidence tail every harvested verdict cites, relative to the store root. */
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

/**
 * The receipt a session reviewer's own verdict file earns. The PR whose head the review bound to is the one attested; a
 * head that has moved since is not, so a stale verdict can never clear a new commit.
 */
export async function harvestSessionVerdict(
  d: Deps,
  job: ReviewRunJob,
): Promise<{ readonly verdict: "CLEAR" | "BLOCK" } | { readonly failure: string } | undefined> {
  if (job.verdictPath === undefined || job.sha === undefined || !isPrId(job.pr)) return undefined;
  const verdict = readVerdictLine(job.verdictPath);
  if (verdict === undefined) return undefined;
  try {
    const head = await headSha(d, parsePr(job.pr));
    if (head !== job.sha) return undefined;
    await attest(d, job.pr, {
      verdict,
      reviewer: `reviewer session ${job.session ?? job.job}`,
      evidence: [verdictEvidence(job.job)],
    });
    return { verdict };
  } catch (e) {
    return { failure: `cannot record the verdict from ${verdictEvidence(job.job)}: ${firstLine(e)}` };
  }
}
