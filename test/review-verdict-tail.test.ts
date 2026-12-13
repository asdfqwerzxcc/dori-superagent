// Only the bottom of a reviewer's output decides: an echoed prompt or an earlier verdict higher up never answers for it.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { review } from "../src/review-pr.ts";
import { scanVerdicts } from "../src/verdict.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";

const head = "a".repeat(40);
const prompts = (name: string): string => readFileSync(join(import.meta.dir, "..", "prompts", name), "utf8");

function gh(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x\n+line\n" };
    return { code: 1, stdout: "" };
  };
}

describe("the shipped reviewer prompts never spell out a verdict line", () => {
  test("a reviewer that echoes either prompt answers nothing", () => {
    expect(scanVerdicts(prompts("review.md")).kind).toBe("none");
    expect(scanVerdicts(prompts("review-lane.md")).kind).toBe("none");
  });

  test("an echoed prompt followed by the reviewer's own verdict still decides", () => {
    const echoed = `${prompts("review-lane.md")}\nno findings\nVERDICT: BLOCK`;
    expect(scanVerdicts(echoed)).toEqual({ kind: "verdict", verdict: "BLOCK" });
  });
});

describe("the verdict is read from the pane's bottom", () => {
  test("a verdict near the top of a long report decides nothing", () => {
    const report = ["VERDICT: CLEAR", ...Array.from({ length: 90 }, (_, i) => `finding ${i}`)].join("\n");
    expect(scanVerdicts(report).kind).toBe("none");
  });

  test("an earlier verdict with a later line above it still stands when nothing follows it", () => {
    expect(scanVerdicts("VERDICT: BLOCK\n\nVERDICT: CLEAR")).toEqual({ kind: "verdict", verdict: "CLEAR" });
  });

  test("a verdict quoted inside a fence whose opener is far above the answer is no answer", () => {
    const quoted = [
      "The reviewer's own notes:",
      "```text",
      ...Array.from({ length: 120 }, (_, i) => `quoted line ${i}`),
      "VERDICT: CLEAR",
    ];
    expect(scanVerdicts(quoted.join("\n")).kind).toBe("none");
  });

  test("an unfinished fence at the end never leaves an earlier verdict active", () => {
    const trailing = ["no findings", "VERDICT: BLOCK", "```", "git status", "clean"].join("\n");
    expect(scanVerdicts(trailing).kind).toBe("none");
  });

  test("a closed fence above the answer does not hide a verdict printed below it", () => {
    const quoted = ["```", "VERDICT: CLEAR", "```", "no findings", "VERDICT: BLOCK"].join("\n");
    expect(scanVerdicts(quoted)).toEqual({ kind: "verdict", verdict: "BLOCK" });
  });

  test("a verdict with anything still under it is treated as no answer at all", () => {
    expect(scanVerdicts("no findings\nVERDICT: CLEAR\nUnverified: the retry path").kind).toBe("none");
    expect(scanVerdicts("no findings\nVERDICT: CLEAR\n  VERDICT: BLOCK").kind).toBe("none");
  });

  test("a reviewer that quotes its own prompt inside a fence writes no receipt", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = () => ({
      code: 0,
      stdout: ["quoting the instructions:", "```", `${`x\n`.repeat(100)}VERDICT: CLEAR`, "```"].join("\n"),
    });
    await expect(review(d, "o/r#9")).rejects.toThrow("no VERDICT line");
    expect(d.store.receipt("o/r#9", head)).toBeUndefined();
  });

  test("a review that cites a verdict but never prints one writes no receipt", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = () => ({
      code: 0,
      stdout: ["The prompt says to print VERDICT: CLEAR when there is nothing to report.", "Unverified: none"].join(
        "\n",
      ),
    });
    await expect(review(d, "o/r#7")).rejects.toThrow("no VERDICT line");
    expect(d.store.receipt("o/r#7", head)).toBeUndefined();
  });

  test("a reviewer whose last line is the verdict records it", async () => {
    const { w, d } = setup();
    gh(w);
    w.reviewer = () => ({ code: 0, stdout: "MEDIUM src/a.ts:3 no test for the retry\nVERDICT: BLOCK" });
    expect((await review(d, "o/r#8")).verdict).toBe("BLOCK");
    expect(d.store.receipt("o/r#8", head)!.verdict).toBe("BLOCK");
  });
});
