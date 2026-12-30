import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ready, startLane } from "../src/lanes.ts";
import { reviewLane } from "../src/review-lane.ts";
import { review } from "../src/review-pr.ts";
import type { World } from "./fake.ts";
import { fakeGit, type Repo } from "./fake-git.ts";
import { setup } from "./harness-setup.ts";

const base = "a".repeat(40);
const tip = "b".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";

function gh(w: World, headRefName: string, prDiff: string, opts: { diffFails?: boolean } = {}): void {
  w.gh = (argv) => {
    if (argv[1] === "view" && argv.includes("headRefOid"))
      return { code: 0, stdout: JSON.stringify({ headRefOid: tip }) };
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefName, title: "t", body: "b" }) };
    if (argv[1] === "diff")
      return opts.diffFails === true
        ? { code: 1, stdout: "", stderr: "gh: server error" }
        : { code: 0, stdout: prDiff };
    return { code: 1, stdout: "" };
  };
}

function capture(w: World): () => string {
  let text = "";
  w.reviewer = (_argv, options) => {
    text = String(options?.stdin ?? "");
    lastCwd = w.calls.at(-1)!.cwd;
    lastSandboxDiff = lastCwd === undefined ? undefined : readFileSync(join(lastCwd, "pr.diff"), "utf8");
    return { code: 0, stdout: "VERDICT: CLEAR" };
  };
  return () => text;
}

let lastCwd: string | undefined;
let lastSandboxDiff: string | undefined;

const ghDiffCalls = (w: World): number => w.calls.filter((call) => call.cmd === "gh" && call.argv[1] === "diff").length;

async function laneWorld(keys: readonly string[] = ["fix-login"]) {
  const s = setup();
  const repo: Repo = { head: base, mergeBase: base, diff };
  fakeGit(s.w, repo);
  for (const key of keys) {
    await startLane(s.d, key, s.brief, { group: "w1" });
    await ready(s.d, key, "done", ["file:///x"]);
  }
  repo.head = tip;
  return { ...s, repo };
}

describe("lane review prompt", () => {
  test("dori review <key> feeds the lane prompt the brief, diff, checkout and exact range", async () => {
    const { w, d } = await laneWorld();
    const promptText = capture(w);
    expect(await reviewLane(d, "fix-login")).toMatchObject({ verdict: "CLEAR", tip });
    const text = promptText();
    expect(text).toContain("Review the work of lane fix-login");
    expect(text).toContain("at exactly tip " + tip);
    expect(text).toContain("(base " + base + ")");
    expect(text).toContain("Fix the flaky login test.");
    expect(text).toContain("+export const x = 1;");
    expect(text).toContain(d.store.laneDiffPath("fix-login", tip));
    expect(text).toContain("The lane's checkout at this tip is");
    expect(text).not.toContain("{{");
    expect(lastSandboxDiff).toBe(diff);
    expect(lastCwd?.startsWith(join(d.store.root, "review-sandbox"))).toBe(true);
  });

  test("the lane prompt points Rust verification at scripts/check-desktop.sh when present, without weakening the bun rules", async () => {
    const { w, d } = await laneWorld();
    const promptText = capture(w);
    await reviewLane(d, "fix-login");
    const text = promptText();
    expect(text).toMatch(/when the repository has `scripts\/check-desktop\.sh` \(or an equivalent/i);
    expect(text).toContain("cargo fmt");
    expect(text).toContain("clippy");
    expect(text).toContain("CARGO_TARGET_DIR");
    expect(text).toContain("do not require it");
    expect(text).toContain("bun run typecheck");
    expect(text).toContain("bun test");
    expect(text).toContain("Do not modify any file");
    expect(text).toContain("VERDICT: <CLEAR|BLOCK>");
  });

  test("lane reviewers of one repository share the cargo cache keyed by the main checkout", async () => {
    const { w, d } = await laneWorld(["fix-login", "fix-signup"]);
    const seen: { cwd?: string; cache?: string }[] = [];
    w.reviewer = (_argv, options) => {
      seen.push({ cwd: options?.cwd, cache: options?.env?.["CARGO_TARGET_DIR"] });
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect((await reviewLane(d, "fix-login")).verdict).toBe("CLEAR");
    expect((await reviewLane(d, "fix-signup")).verdict).toBe("CLEAR");
    expect(seen).toHaveLength(2);
    for (const run of seen) {
      expect(run.cache).toBeDefined();
      expect(run.cache!.startsWith(join(d.store.root, "review-cache"))).toBe(true);
      expect(run.cache!.startsWith(run.cwd!)).toBe(false);
    }
    expect(seen[0]!.cache).toBe(seen[1]!.cache);
  });

  test("a PR on a lane branch stays on the ordinary PR prompt and the server diff", async () => {
    const { w, d } = await laneWorld();
    let text = "";
    w.reviewer = (_argv, options) => {
      text = String(options?.stdin ?? "");
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    gh(w, "lane/fix-login", "diff --git a/src/y.ts b/src/y.ts\n+PR DIFF\n");
    expect(await review(d, "o/r#8")).toEqual({ verdict: "CLEAR", sha: tip });
    expect(text).toContain("Review pull request o/r#8");
    expect(text).toContain("+PR DIFF");
    expect(text).not.toContain("Review the work of lane");
    expect(ghDiffCalls(w)).toBe(1);
    expect(d.store.laneReceipt("fix-login", tip)).toBeUndefined();
  });

  test("a long brief keeps the lane contract after truncation", async () => {
    const s = setup();
    const longBrief = join(s.d.store.root, "long-brief.md");
    writeFileSync(longBrief, `LONG-BRIEF-MARKER\n${"x".repeat(14_000)}\n`);
    const repo: Repo = { head: base, mergeBase: base, diff };
    fakeGit(s.w, repo);
    await startLane(s.d, "long-lane", longBrief, { group: "w1" });
    await ready(s.d, "long-lane", "done", ["file:///x"]);
    repo.head = tip;
    const promptText = capture(s.w);
    await reviewLane(s.d, "long-lane");
    const text = promptText();
    expect(text).toContain("LONG-BRIEF-MARKER");
    expect(text).toContain("the lane contract follows unchanged");
    expect(text).toContain("**Prohibitions**");
    expect(text).toContain("### Pause safely");
  });
});
