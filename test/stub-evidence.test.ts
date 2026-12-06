import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { prompt } from "../src/harness.ts";
import { CEILING_VARS } from "../src/worker-limits.ts";

const RULE =
  "A skipped or todo test, a test whose body is empty, a test that only calls the code without asserting, and an " +
  "assertion that cannot fail (a constant predicate, a try/catch that swallows, a test that only prints) count as " +
  "**no evidence**. On the flash/default path a D3+ change that rests on such tests is a HIGH finding (same slot as " +
  "the existing missing-evidence rule). On a high category, an invariant whose only coverage is such a test is " +
  "uncovered and therefore a HIGH finding; a stub test that is not load-bearing is noted in the findings.";

const REVIEW_DOC_RULE =
  "The missing-evidence rule counts a skipped or todo test, an empty test body, a test that only calls the code " +
  "without asserting and an assertion that cannot fail (a constant predicate, a try/catch that swallows, a test that " +
  "only prints) as **no evidence**: on the flash/default path a D3+ change that rests on such tests is HIGH, and on " +
  "a high category an invariant whose only coverage is such a test is uncovered and therefore HIGH, while a stub " +
  "test that is not load-bearing is a note.";

const ROOT = resolve(import.meta.dir, "..");

const review = (): string =>
  prompt("review.md", {
    pr: "owner/repo#1",
    sha: "abc",
    title: "t",
    body: "b",
    diff: "d",
    diffPath: "p",
      verdictPath: "/d/verdict.txt",
    dori: "dori",
    ...CEILING_VARS,
  });

const laneReview = (): string =>
  prompt("review-lane.md", {
    key: "k",
    tip: "t",
    base: "b",
    brief: "brief",
    diff: "d",
    diffPath: "p",
      verdictPath: "/d/verdict.txt",
    checkout: "c",
    dori: "dori",
    ...CEILING_VARS,
  });

const laneFooter = (): string => prompt("lane-footer.md", { key: "k", dori: "dori", ...CEILING_VARS });

const indexOfPresent = (text: string, needle: string): number => {
  const at = text.indexOf(needle);
  expect(at).toBeGreaterThanOrEqual(0);
  return at;
};

describe("stub evidence rule", () => {
  test("both review prompts carry the rule inside the missing-evidence contract", () => {
    for (const text of [review(), laneReview()]) {
      expect(text).toContain(RULE);
      expect(indexOfPresent(text, RULE)).toBeGreaterThan(
        indexOfPresent(text, "A D3+ change on the flash/default path"),
      );
      expect(indexOfPresent(text, RULE)).toBeLessThan(indexOfPresent(text, "List each finding as:"));
      expect(text).not.toContain("{{");
    }
  });

  test("the lane footer states the rule a lane will be caught by", () => {
    const footer = laneFooter();
    expect(footer).toContain(RULE);
    expect(indexOfPresent(footer, RULE)).toBeGreaterThan(indexOfPresent(footer, "### Invariants (D3+)"));
    expect(indexOfPresent(footer, RULE)).toBeLessThan(indexOfPresent(footer, "### Prohibitions"));
    expect(footer).not.toContain("{{");
  });

  test("the docs mirror the rule and the high-category scoping", () => {
    const workflow = readFileSync(join(ROOT, "docs", "workflow.md"), "utf8");
    expect(workflow).toContain("### 스텁 테스트는 증거가 아니다");
    expect(workflow).toContain("스텁 테스트 규칙도 같은 미러를 갖는다");
    expect(workflow).toContain(RULE);

    const reviewDoc = readFileSync(join(ROOT, "docs", "review.md"), "utf8");
    expect(reviewDoc.replace(/\s+/g, " ")).toContain(REVIEW_DOC_RULE);
  });
});
