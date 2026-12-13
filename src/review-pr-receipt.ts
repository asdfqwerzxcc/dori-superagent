import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { capReviewText, reviewTextPath, summarizeReview } from "./review-text.ts";

export function saveReviewOutput(
  root: string,
  pr: string,
  sha: string,
  text: string,
  suffix: string,
  full = false,
): string {
  const name = `${pr.replaceAll("/", "__").replace("#", "_")}@${sha}-${randomUUID()}.${suffix}.txt`;
  const path = join(root, "receipts", name);
  const body = full ? capReviewText(text) : text.split(/\r?\n/).slice(-200).join("\n");
  writeFileSync(path, body, { flag: "wx", mode: 0o600 });
  return path;
}

export function saveReviewReceipt(
  d: Deps,
  pr: string,
  sha: string,
  full: string,
  model: string,
  verdict: "CLEAR" | "BLOCK",
): void {
  const reviewPath = reviewTextPath(d.store.root, pr, sha);
  try {
    mkdirSync(join(d.store.root, "receipts"), { recursive: true });
    writeFileSync(reviewPath, capReviewText(full), { mode: 0o600 });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    process.stderr.write(`dori: could not save the full reviewer output to ${reviewPath} (${why})\n`);
  }
  d.store.saveReceipt({ pr, sha, verdict, model, at: d.now(), summary: summarizeReview(full) });
}
import { randomUUID } from "node:crypto";
