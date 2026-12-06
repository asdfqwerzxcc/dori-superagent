import { describe, expect, test } from "bun:test";
import { mergeGate } from "../src/gate.ts";
import type { Deps } from "../src/harness.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";

// The merge gate is a rule module over receipts and checks; a review session feeds it and this file never opens one.
// The review process itself is covered by review-session and review-supervise; the deleted omo -p reviewer (fallback
// model, stdin argv, hook argv limit) no longer exists.
const head = "a".repeat(40);

const clear = (d: Deps, pr: string, sha: string = head, verdict: "CLEAR" | "BLOCK" = "CLEAR") =>
  d.store.saveReceipt({ pr, sha, verdict, model: "review-session", at: d.now(), summary: "review session j1" });

type GhResult = { readonly code: number; readonly stdout: string; readonly stderr?: string };
type Runs = { workflow_runs?: unknown[]; total_count?: number } | { fail: string } | { body: string };
const noChecks: GhResult = { code: 1, stdout: "", stderr: "no checks reported on the 'main' branch" };
const green: GhResult = { code: 0, stdout: JSON.stringify([{ name: "test", bucket: "pass" }]) };

function gh(w: World, checks: unknown[] | GhResult = green, workflows: number | GhResult = 1, runs: Runs = {}) {
  w.gh = (argv) => {
    if (argv[1] === "view") return { code: 0, stdout: JSON.stringify({ headRefOid: head, title: "t", body: "b" }) };
    if (argv[1] === "checks") return Array.isArray(checks) ? { code: 0, stdout: JSON.stringify(checks) } : checks;
    if (argv[0] === "api" && argv[1]?.endsWith("/actions/workflows"))
      return typeof workflows === "number" ? { code: 0, stdout: `${workflows}\n` } : workflows;
    if (argv[0] === "api") {
      if ("fail" in runs) return { code: 1, stdout: "", stderr: runs.fail };
      if ("body" in runs) return { code: 0, stdout: runs.body };
      const list = runs.workflow_runs ?? [];
      return {
        code: 0,
        stdout: JSON.stringify({ total_count: runs.total_count ?? list.length, workflow_runs: list }),
      };
    }
    if (argv[1] === "merge") return { code: 0, stdout: "" };
    return { code: 1, stdout: "" };
  };
}

describe("review + merge gate", () => {
  test("merge is refused without a receipt or with BLOCK; allowed at CLEAR + green or no checks", async () => {
    const { w, d } = setup();
    gh(w, noChecks, 0);
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("no review receipt");
    clear(d, "o/r#7", head, "BLOCK");
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("is BLOCK");
    clear(d, "o/r#7");
    expect(await mergeGate(d, "o/r#7")).toBe(`MERGED o/r#7 head=${head}`);
    gh(
      w,
      [
        { name: "test", bucket: "fail" },
        { name: "lint", bucket: "pass" },
      ],
      1,
    );
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("test=fail");
    gh(w, [{ name: "test", bucket: "skipping" }], 1);
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("skipped");
    gh(
      w,
      [
        { name: "test", bucket: "pass" },
        { name: "docs", bucket: "skipping" },
      ],
      1,
    );
    expect(await mergeGate(d, "o/r#7")).toBe(`MERGED o/r#7 head=${head}`);
    expect(w.calls.at(-1)!.argv).toContain("--match-head-commit");
    expect(
      w.usage.filter((e) => e.name === "dori.merge_decided").map((e) => (e as { outcome: string }).outcome),
    ).toEqual(["no_receipt", "review_block", "merged", "checks_red", "checks_red", "merged"]);
  });

  test("a repo with workflows and no reported checks refuses", async () => {
    const { w, d } = setup();
    gh(w, noChecks, 1);
    clear(d, "o/r#7");
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("1 workflow");
    expect(w.calls.some((call) => call.cmd === "gh" && call.argv[1] === "merge")).toBe(false);
  });

  test("a gh failure or unreadable output is a refusal", async () => {
    const { w, d } = setup();
    gh(w, { code: 1, stdout: "", stderr: "HTTP 502: bad gateway" }, 1);
    clear(d, "o/r#7");
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("HTTP 502");
    gh(w, { code: 0, stdout: "not json" }, 1);
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("unreadable");
    gh(w, { code: 0, stdout: "[]" }, 1);
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("empty list");
    expect(w.calls.some((call) => call.cmd === "gh" && call.argv[1] === "merge")).toBe(false);
  });

  test("a workflow lookup failure refuses", async () => {
    const { w, d } = setup();
    gh(w, noChecks, { code: 1, stdout: "", stderr: "HTTP 500: workflows unavailable" });
    clear(d, "o/r#7");
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("HTTP 500");
    expect(w.calls.some((call) => call.cmd === "gh" && call.argv[1] === "merge")).toBe(false);
  });

  test("an unreadable workflow count refuses instead of merging", async () => {
    const { w, d } = setup();
    gh(w, noChecks, { code: 0, stdout: "" });
    clear(d, "o/r#7");
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("(empty or whitespace)");
    gh(w, noChecks, { code: 0, stdout: "  \n" });
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("(empty or whitespace)");
    expect(w.calls.some((call) => call.cmd === "gh" && call.argv[1] === "merge")).toBe(false);
  });

  test("pending checks refuse", async () => {
    const { w, d } = setup();
    gh(w, [{ name: "test", bucket: "pending" }], 1);
    clear(d, "o/r#7");
    await expect(mergeGate(d, "o/r#7")).rejects.toThrow("test=pending");
    expect(w.calls.some((call) => call.cmd === "gh" && call.argv[1] === "merge")).toBe(false);
  });

  test("all-skipped checks with zero workflows are checks=none", async () => {
    const { w, d } = setup();
    gh(w, [{ name: "test", bucket: "skipping" }], 0);
    clear(d, "o/r#7");
    expect(await mergeGate(d, "o/r#7")).toBe(`MERGED o/r#7 head=${head}`);
  });

  test("a held head lock is a review in progress and refuses, dry run included", async () => {
    const { w, d } = setup();
    gh(w);
    clear(d, "o/r#7");
    const release = d.store.lockReceipt("o/r#7", head, d.now());
    expect(release).toBeDefined();
    try {
      await expect(mergeGate(d, "o/r#7")).rejects.toThrow("review_in_progress");
      await expect(mergeGate(d, "o/r#7", { dryRun: true })).rejects.toThrow("review_in_progress");
    } finally {
      release?.();
    }
    expect(await mergeGate(d, "o/r#7", { dryRun: true })).toBe(`MERGE_OK o/r#7 head=${head} (dry run)`);
  });
});
