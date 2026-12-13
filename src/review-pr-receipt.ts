import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capReviewText, reviewTextPath } from "./review-text.ts";
import type { Deps } from "./harness.ts";

export const saveReviewOutput = (
  d: Deps,
  prId: string,
  sha: string,
  text: string,
  suffix: string,
  full = false,
): string => {
  const name = `${prId.replaceAll("/", "__").replace("#", "_")}@${sha}-${randomUUID()}.${suffix}.txt`;
  const path = join(d.store.root, "receipts", name);
  const body = full ? capReviewText(text) : text.split(/\r?\n/).slice(-200).join("\n");
  writeFileSync(path, body, { flag: "wx", mode: 0o600 });
  return path;
};

export const saveReviewReceiptText = (d: Deps, prId: string, sha: string, text: string): void => {
  const path = reviewTextPath(d.store.root, prId, sha);
  try {
    mkdirSync(join(d.store.root, "receipts"), { recursive: true });
    writeFileSync(path, capReviewText(text), { mode: 0o600 });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    process.stderr.write(`dori: could not save the full reviewer output to ${path} (${why})\n`);
  }
};
