import { describe, expect, test } from "bun:test";
import { prompt } from "../src/harness.ts";
import { CEILING_VARS } from "../src/worker-limits.ts";

// A diff inside the prompt is not a prompt: `omo -p` reads a fenced `diff --git` / `@@` body off stdin as markup it
// has to interpret, and a real PR diff there stalls the reviewer before it emits a byte. The sandbox already writes the
// diff to pr.diff, so both prompts carry a pointer to that file instead of the body.

const DIFF = "diff --git a/src/x.ts b/src/x.ts\nindex 1111111..2222222 100644\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n";

const review = (): string =>
  prompt("review.md", { pr: "owner/repo#1", sha: "abc", title: "t", diff: DIFF, verdictPath: "v", ...CEILING_VARS });

const laneReview = (): string =>
  prompt("review-lane.md", {
    key: "k",
    tip: "t",
    base: "b",
    brief: "brief",
    diff: DIFF,
    diffPath: "p",
    verdictPath: "v",
    checkout: "c",
    ...CEILING_VARS,
  });

describe("the review prompts point at the diff file instead of inlining it", () => {
  for (const [name, render] of [
    ["review.md", review],
    ["review-lane.md", laneReview],
  ] as const) {
    test(`${name} sends the reviewer to pr.diff and carries no diff body`, () => {
      const text = render();
      expect(text).toContain("pr.diff");
      expect(text).not.toContain("```diff");
      expect(text).not.toContain(DIFF);
      expect(text).not.toContain("diff --git");
      expect(text).not.toContain("@@ -1,2 +1,2 @@");
      expect(text).not.toContain("{{");
    });
  }

  test("a lane prompt still names the saved artifact the verdict is attested against", () => {
    expect(laneReview()).toContain("saved at p");
  });
});

describe("the review prompts bound the verification commands", () => {
  for (const [name, render] of [
    ["review.md", review],
    ["review-lane.md", laneReview],
  ] as const) {
    test(`${name} names the touched test files instead of the whole suite`, () => {
      const text = render();
      expect(text).toContain("bun test <path>");
      expect(text).not.toContain("`bun test` for the files it touches");
      expect(text).toContain("never wait past 120 seconds");
    });
  }
});
