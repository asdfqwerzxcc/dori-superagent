import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStartTime } from "../src/process-identity.ts";
import { review } from "../src/review-pr.ts";
import { cleanupReviewSandbox, sweepReviewSandboxOrphans, type ReviewSandboxCleanup } from "../src/review-sandbox.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";

const head = "d".repeat(40);

function github(w: World, headOid = head): void {
  w.gh = (argv) => {
    if (argv[1] === "view")
      return {
        code: 0,
        stdout: argv.includes("headRefOid")
          ? JSON.stringify({ headRefOid: headOid })
          : JSON.stringify({ title: "t", body: "b", headRefName: "feature/x" }),
      };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x" };
    return { code: 1, stdout: "" };
  };
}

const sandboxDirs = (d: { store: { root: string } }): string[] => readdirSync(join(d.store.root, "review-sandbox"));

describe("dori review sandbox", () => {
  test("cleanup retries transient locks and records permanent failures as orphans", () => {
    const { d } = setup();
    const dir = join(d.store.root, "review-sandbox", "locked");
    let attempts = 0;
    const result = cleanupReviewSandbox(d.store.root, dir, "job-1", {
      maxAttempts: 3,
      retryDelayMs: 0,
      wait: () => {},
      remove: () => {
        attempts++;
        if (attempts < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    expect(result.removed).toBe(true);
    expect(attempts).toBe(3);

    const failed = cleanupReviewSandbox(d.store.root, dir, "job-2", {
      maxAttempts: 2,
      retryDelayMs: 0,
      wait: () => {},
      remove: () => {
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      },
    });
    expect(failed.removed).toBe(false);
    expect(readFileSync(join(d.store.root, "state", "reviews", "orphan-sandboxes.txt"), "utf8")).toContain("job-2");

    const swept = sweepReviewSandboxOrphans(d.store.root, {
      remove: () => {
        throw Object.assign(new Error("still locked"), { code: "EBUSY" });
      },
      maxAttempts: 1,
      retryDelayMs: 0,
      wait: () => {},
    });
    expect(swept.remaining).toBe(1);
  });

  test("takes over an old lock whose recorded owner is dead and persists the orphan", async () => {
    const { d } = setup();
    const reviews = join(d.store.root, "state", "reviews");
    mkdirSync(reviews, { recursive: true });
    const dead = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
    const pid = dead.pid;
    await dead.exited;
    writeFileSync(join(reviews, "orphan-sandboxes.txt.lock"), JSON.stringify({ pid, startTime: 1, at: 0 }));
    const result = cleanupReviewSandbox(d.store.root, join(d.store.root, "missing"), "stale-job", {
      maxAttempts: 1,
      remove: () => {
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      },
      now: () => 60_001,
      orphanLockAttempts: 1,
      orphanLockDelayMs: 0,
    });
    expect(result.removed).toBe(false);
    expect(readFileSync(join(reviews, "orphan-sandboxes.txt"), "utf8")).toContain("stale-job");
  });

  test("keeps an orphan in the fallback file when its lock cannot be taken", () => {
    const { d } = setup();
    const reviews = join(d.store.root, "state", "reviews");
    mkdirSync(reviews, { recursive: true });
    writeFileSync(
      join(reviews, "orphan-sandboxes.txt.lock"),
      JSON.stringify({ pid: process.pid, startTime: processStartTime(process.pid), at: Date.now() }),
    );
    cleanupReviewSandbox(d.store.root, join(d.store.root, "missing"), "fallback-job", {
      maxAttempts: 1,
      remove: () => {
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      },
      orphanLockAttempts: 1,
      orphanLockDelayMs: 0,
    });
    const swept = sweepReviewSandboxOrphans(d.store.root, {
      maxAttempts: 1,
      remove: () => {},
      orphanLockAttempts: 1,
      orphanLockDelayMs: 0,
    });
    expect(swept).toEqual({ attempted: 1, removed: 1, remaining: 0 });
  });

  test("a cleanup failure does not erase a completed verdict", async () => {
    const { w, d } = setup();
    github(w);
    w.reviewer = () => ({ code: 0, stdout: "VERDICT: CLEAR" });
    const cleanup: ReviewSandboxCleanup = {
      removed: false,
      path: "locked-sandbox",
      error: "EBUSY",
    };
    const result = await review(d, "o/r#9", undefined, {
      cleanupSandbox: () => cleanup,
    });
    expect(result.verdict).toBe("CLEAR");
    expect(d.store.receipt("o/r#9", head)?.verdict).toBe("CLEAR");
  });

  test("the next review sweeps an orphan sandbox before creating its own", async () => {
    const { w, d } = setup();
    github(w);
    const orphan = join(d.store.root, "review-sandbox", "orphan");
    mkdirSync(orphan, { recursive: true });
    cleanupReviewSandbox(d.store.root, orphan, "job-1", {
      maxAttempts: 1,
      remove: () => {
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      },
    });
    w.reviewer = () => ({ code: 0, stdout: "VERDICT: CLEAR" });
    await review(d, "o/r#9");
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(join(d.store.root, "state", "reviews", "orphan-sandboxes.txt"))).toBe(false);
  });

  test("the built-in reviewer runs read-only in its own throwaway checkout of the exact head, removed afterwards", async () => {
    const { w, d } = setup();
    github(w);
    let seen: { argv: readonly string[]; cwd: string | undefined; diff: string; pr: string } | undefined;
    w.reviewer = (argv) => {
      const cwd = w.calls.at(-1)!.cwd;
      seen = {
        argv,
        cwd,
        diff: cwd ? readFileSync(join(cwd, "pr.diff"), "utf8") : "",
        pr: cwd ? readFileSync(join(cwd, "pr.md"), "utf8") : "",
      };
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect((await review(d, "o/r#9")).verdict).toBe("CLEAR");

    const argv = seen!.argv;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("read,grep,find,ls,bash");
    expect(argv.indexOf("--tools")).toBeGreaterThan(-1);
    const cwd = seen!.cwd!;
    expect(cwd.startsWith(join(d.store.root, "review-sandbox"))).toBe(true);
    expect(seen!.diff).toBe("diff --git a/x b/x");
    expect(seen!.pr).toBe("t\n\nb");
    const repo = join(cwd, "repo");
    const git = w.calls.filter((c) => c.cmd === "git").map((c) => c.argv.join(" "));
    expect(git).toEqual([
      `init -q ${repo}`,
      `-c credential.helper= -c credential.helper=!gh auth git-credential -C ${repo} fetch -q --depth 1 https://github.com/o/r.git ${head}`,
      `-C ${repo} checkout -q --detach ${head}`,
    ]);
    expect(existsSync(cwd)).toBe(false);
    expect(sandboxDirs(d)).toEqual([]);
  });

  test("a reviewCommand hook is the operator's own command: no sandbox, no git, no cwd", async () => {
    const { w, d } = setup();
    github(w);
    writeFileSync(
      join(d.store.root, "config.json"),
      JSON.stringify({ hooks: { reviewCommand: ["my-reviewer", "{sha}"] } }),
    );
    expect((await review(d, "o/r#9")).verdict).toBe("CLEAR");
    expect(w.calls.filter((c) => c.cmd === "git")).toEqual([]);
    expect(w.calls.find((c) => c.cmd === "my-reviewer")).toEqual({ cmd: "my-reviewer", argv: [head] });
  });

  test("a head that is not a 40-hex sha is refused before any git call", async () => {
    const { w, d } = setup();
    github(w, "abc1234");
    await expect(review(d, "o/r#9")).rejects.toThrow("not a commit sha");
    expect(w.calls.filter((c) => c.cmd === "git")).toEqual([]);
    expect(existsSync(join(d.store.root, "review-sandbox"))).toBe(false);
  });

  test("a head the store refuses is never handed to git either", async () => {
    const { w, d } = setup();
    github(w, "--upload-pack=x");
    await expect(review(d, "o/r#9")).rejects.toThrow("--upload-pack=x");
    expect(w.calls.filter((c) => c.cmd === "git")).toEqual([]);
  });

  test("a checkout that fails writes no receipt, never starts the reviewer, and leaves no sandbox behind", async () => {
    const { w, d } = setup();
    github(w);
    w.sandboxGit = (argv) =>
      argv.includes("fetch") ? { code: 128, stdout: "", stderr: "not our ref" } : { code: 0, stdout: "" };
    let reviewed = false;
    w.reviewer = () => {
      reviewed = true;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    await expect(review(d, "o/r#9")).rejects.toThrow("not our ref");
    expect(reviewed).toBe(false);
    expect(d.store.receipt("o/r#9", head)).toBeUndefined();
    expect(sandboxDirs(d)).toEqual([]);
  });

  test("the fallback reviewer is read-only in the same sandbox, never a second reviewer with every tool", async () => {
    const { w, d } = setup();
    github(w);
    writeFileSync(join(d.store.root, "config.json"), JSON.stringify({ reviewFallbackModel: "fallback/model" }));
    const runs: { argv: readonly string[]; cwd: string | undefined }[] = [];
    w.reviewer = (argv) => {
      runs.push({ argv, cwd: w.calls.at(-1)!.cwd });
      return runs.length === 1 ? { code: 0, stdout: "no verdict here" } : { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect((await review(d, "o/r#11")).verdict).toBe("CLEAR");
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run.argv[run.argv.indexOf("--tools") + 1]).toBe("read,grep,find,ls,bash");
      expect(run.cwd?.startsWith(join(d.store.root, "review-sandbox"))).toBe(true);
    }
  });
});
