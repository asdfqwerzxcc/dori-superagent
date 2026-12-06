import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prompt } from "../src/harness.ts";
import { scanVerdicts } from "../src/verdict.ts";
import { CEILING_VARS } from "../src/worker-limits.ts";

const verdictOf = (text: string) => {
  const scan = scanVerdicts(text);
  return scan.kind === "verdict" ? scan.verdict : scan.kind;
};

describe("verdict parsing", () => {
  test("legacy plain lines and whole-line emphasis are accepted", () => {
    const accepted = [
      ["plain", "no findings\nVERDICT: CLEAR", "CLEAR"],
      ["legacy rationale", "VERDICT: CLEAR — 4 LOW findings", "CLEAR"],
      ["legacy parenthetical", "VERDICT: BLOCK   (at least one HIGH finding)", "BLOCK"],
      ["bold", "**VERDICT: CLEAR**", "CLEAR"],
      ["backticks", "`VERDICT: CLEAR`", "CLEAR"],
      ["spaced emphasis", "** VERDICT: CLEAR **", "CLEAR"],
      ["bold keyword", "**VERDICT**: CLEAR", "CLEAR"],
      ["nested emphasis", "**_VERDICT: CLEAR_**", "CLEAR"],
      ["bold backticks", "**`VERDICT: CLEAR`**", "CLEAR"],
      ["fenced example then real", "```\nVERDICT: BLOCK\n```\n\n**VERDICT: CLEAR**", "CLEAR"],
    ] as const;
    for (const [name, text, want] of accepted)
      expect({ name, verdict: verdictOf(text) }).toEqual({ name, verdict: want });
  });

  test("markers, indentation, trailing prose and prose mentions never decide", () => {
    const refused = [
      ["bullet", "- **VERDICT: BLOCK**"],
      ["asterisk bullet", "* **VERDICT: CLEAR**"],
      ["blockquote", "> VERDICT: CLEAR"],
      ["ordered list", "1. VERDICT: CLEAR"],
      ["indented", "  VERDICT: CLEAR"],
      ["indented code block", "    VERDICT: CLEAR"],
      ["bold with trailing sentence", "**VERDICT: CLEAR** — no HIGH or MEDIUM findings"],
      ["em-dash prose behind a bullet", "Findings:\n- VERDICT: CLEAR — is required before merging\n- another note"],
      ["prose mention", "I cannot give a VERDICT: CLEAR without a diff."],
      ["heading", "### VERDICT: CLEAR"],
      ["unclosed fence", "```\nsome code\nVERDICT: BLOCK"],
      ["word continues", "VERDICT: CLEARLY"],
      ["hyphen continues", "VERDICT: CLEAR-ISH"],
    ] as const;
    for (const [name, text] of refused) expect({ name, verdict: verdictOf(text) }).toEqual({ name, verdict: "none" });
  });

  test("plain lines keep last-match; a plain/decorated conflict is ambiguous", () => {
    expect(verdictOf("Example:\nVERDICT: BLOCK\n\nVERDICT: CLEAR")).toBe("CLEAR");
    expect(verdictOf("VERDICT: BLOCK\nVERDICT:CLEAR")).toBe("CLEAR");
    expect(verdictOf("VERDICT: BLOCK\n  VERDICT: CLEAR")).toBe("BLOCK");
    expect(verdictOf("HIGH a.ts:1\nVERDICT: BLOCK\n\nExample of the required line:\n\n    VERDICT: CLEAR")).toBe(
      "BLOCK",
    );
    expect(verdictOf("HIGH src/a.ts:3 no test\nVERDICT: BLOCK\n\n**VERDICT: CLEAR**")).toBe("ambiguous");
    expect(verdictOf("**VERDICT: CLEAR**\n\n**VERDICT: BLOCK**")).toBe("ambiguous");
    expect(verdictOf("````\n```\nVERDICT: CLEAR\n```\n````\n\nVERDICT: BLOCK")).toBe("BLOCK");
  });

  test("the shipped review prompts never parse as a verdict", () => {
    for (const [name, vars] of [
      [
        "review.md",
        {
          pr: "o/r#1",
          sha: "abc",
          title: "t",
          body: "b",
          diffPath: "/d/pr.diff",
          verdictPath: "/d/verdict.txt",
          job: "j",
        },
      ],
      [
        "review-lane.md",
        {
          key: "k",
          tip: "t",
          base: "b",
          brief: "brief",
          diffPath: "p",
          verdictPath: "/d/verdict.txt",
          checkout: "c",
          job: "j",
        },
      ],
    ] as const) {
      const text = prompt(name, { ...vars, dori: "dori", ...CEILING_VARS });
      expect({ name, verdict: verdictOf(text) }).toEqual({ name, verdict: "none" });
      expect(text).not.toContain("{{");
    }
  });

  test("the lane prompt names the diff file and carries no diff body", () => {
    const text = prompt("review-lane.md", {
      key: "k",
      tip: "t",
      base: "b",
      brief: "brief",
      diffPath: "/saved/lane.diff",
      verdictPath: "/review/verdict.txt",
      checkout: "c",
      job: "j",
      dori: "dori",
      ...CEILING_VARS,
    });
    expect(text).toContain("/saved/lane.diff");
    expect(text).toContain("/review/verdict.txt");
    expect(text).toContain("verdict.txt");
    expect(text).not.toContain("```diff");
    expect(text).not.toContain("diff --git");
  });

  test("the prompt files on disk still match what the harness renders", () => {
    const onDisk = readFileSync(join(import.meta.dir, "..", "prompts", "review.md"), "utf8");
    expect(onDisk).toContain("{{diffPath}}");
    expect(onDisk).not.toContain("{{diff}}");
  });
});
