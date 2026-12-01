import { describe, expect, test } from "bun:test";
import { prompt } from "../src/harness.ts";
import { CEILING_VARS } from "../src/worker-limits.ts";

const RULE =
  "A skipped or todo test, a test whose body is empty, and an assertion that cannot fail (a constant predicate, a " +
  "try/catch that swallows, a test that only prints) count as **no evidence**. On the flash/default path a D3+ change " +
  "that rests on such tests is a HIGH finding (same slot as the existing missing-evidence rule); on a high category, note it in " +
  "the findings.";

const review = (): string =>
  prompt("review.md", { pr: "owner/repo#1", sha: "abc", title: "t", diff: "d", ...CEILING_VARS });

const laneReview = (): string =>
  prompt("review-lane.md", {
    key: "k",
    tip: "t",
    base: "b",
    brief: "brief",
    diff: "d",
    diffPath: "p",
    checkout: "c",
    ...CEILING_VARS,
  });

const laneFooter = (): string => prompt("lane-footer.md", { key: "k", dori: "dori", ...CEILING_VARS });

describe("stub evidence rule", () => {
  test("both review prompts carry the rule inside the missing-evidence contract", () => {
    for (const text of [review(), laneReview()]) {
      expect(text).toContain(RULE);
      expect(text.indexOf(RULE)).toBeGreaterThan(text.indexOf("A D3+ change on the flash/default path"));
      expect(text.indexOf(RULE)).toBeLessThan(text.indexOf("List each finding as:"));
      expect(text).not.toContain("{{");
    }
  });

  test("the lane footer states the rule a lane will be caught by", () => {
    const footer = laneFooter();
    expect(footer).toContain(RULE);
    expect(footer.indexOf(RULE)).toBeGreaterThan(footer.indexOf("### Invariants (D3+)"));
    expect(footer.indexOf(RULE)).toBeLessThan(footer.indexOf("### Prohibitions"));
    expect(footer).not.toContain("{{");
  });
});
