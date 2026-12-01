// The text a review hands back: how much of a brief or transcript is kept, and where the full transcript is saved.
// Caps keep a huge input from crowding out the findings, and the head and tail keep the verdict reachable.

import { join } from "node:path";

/** The full reviewer output saved beside the receipt; findings at the head must survive a huge transcript. */
const REVIEW_TEXT_CAP = 65_536;
const SUMMARY_SIDE = 2_000;
/** A lane brief is inlined because the reviewer has no tools; cap it so a huge brief cannot crowd out the diff. */
const BRIEF_CAP = 12_000;
const FOOTER_MARK = "## Lane rules (added by dori for lane ";
const ADDENDUM_MARK = "\n## Family addendum:";

/** The reviewer's contract: the rendered lane brief without the family addendum (procedural tuning, not the brief). */
export function laneContract(text: string): string {
  const at = text.indexOf(ADDENDUM_MARK);
  return (at < 0 ? text : text.slice(0, at)).trimEnd();
}

/** Cap the user brief but keep the lane contract `startLane` appends: the footer is the contract's final copy. */
export function capBrief(text: string): string {
  if (text.length <= BRIEF_CAP) return text;
  const at = text.lastIndexOf(FOOTER_MARK);
  if (at < 0) return `${text.slice(0, BRIEF_CAP)}\n... [brief truncated at ${BRIEF_CAP} characters]`;
  const body = text.slice(0, at).trimEnd();
  const footer = text.slice(at);
  const room = Math.max(0, BRIEF_CAP - footer.length);
  const kept =
    body.length <= room ? body : `${body.slice(0, room)}\n... [brief truncated; the lane contract follows unchanged]`;
  return `${kept}\n\n${footer}`;
}

/** Head and tail: a long transcript keeps the findings at the top and the final verdict at the bottom. */
export const summarizeReview = (text: string): string => {
  const trimmed = text.trim();
  return trimmed.length <= SUMMARY_SIDE * 2
    ? trimmed
    : `${trimmed.slice(0, SUMMARY_SIDE)}\n...\n${trimmed.slice(-SUMMARY_SIDE)}`;
};

export const capReviewText = (text: string): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= REVIEW_TEXT_CAP) return text;
  const half = Math.floor(REVIEW_TEXT_CAP / 2);
  return `${bytes.subarray(0, half).toString("utf8")}\n...\n${bytes.subarray(bytes.length - half).toString("utf8")}`;
};

export const reviewTextPath = (root: string, pr: string, sha: string): string =>
  join(root, "receipts", `${pr.replaceAll("/", "__").replace("#", "_")}@${sha}.review.txt`);
