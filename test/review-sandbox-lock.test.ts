import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupReviewSandbox } from "../src/review-sandbox.ts";
import { setup } from "./harness-setup.ts";

describe("review orphan lock takeover", () => {
  test("does not take over a stale lock with an unreadable owner start time", () => {
    const { d } = setup();
    const lock = join(d.store.root, "state", "reviews", "orphan-sandboxes.txt.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startTime: null, at: 0 }));
    cleanupReviewSandbox(d.store.root, join(d.store.root, "missing"), "null-start", {
      maxAttempts: 1,
      orphanLockAttempts: 1,
      now: () => 60_001,
      remove: () => {
        throw new Error("locked");
      },
    });
    expect(existsSync(lock)).toBe(true);
  });

  test("concurrent stale reclaimers have exactly one atomic takeover winner", async () => {
    if (process.platform !== "win32") return;
    const { d } = setup();
    const reviews = join(d.store.root, "state", "reviews");
    const lock = join(reviews, "orphan-sandboxes.txt.lock");
    const marker = join(reviews, "takeovers.txt");
    mkdirSync(reviews, { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: 999999, startTime: 1, at: 0 }));
    const moduleUrl = new URL("../src/review-sandbox.ts", import.meta.url).href;
    const children = ["a", "b"].map((job) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          [
            `const { appendFileSync } = await import("node:fs");`,
            `const { cleanupReviewSandbox } = await import(${JSON.stringify(moduleUrl)});`,
            `cleanupReviewSandbox(${JSON.stringify(d.store.root)}, ${JSON.stringify(join(d.store.root, job))}, ${JSON.stringify(job)}, { now: () => 60001, orphanLockAttempts: 40, orphanLockDelayMs: 1, remove: () => { throw new Error("locked"); }, afterOrphanLockRename: () => appendFileSync(${JSON.stringify(marker)}, "x") });`,
          ].join("\n"),
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true },
      ),
    );
    await Promise.all(children.map((child) => child.exited));
    expect(readFileSync(marker, "utf8")).toBe("x");
  });

  test("aborts takeover when the renamed lock body changes", () => {
    const { d } = setup();
    const reviews = join(d.store.root, "state", "reviews");
    const lock = join(reviews, "orphan-sandboxes.txt.lock");
    mkdirSync(reviews, { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: 999999, startTime: 1, at: 0 }));
    cleanupReviewSandbox(d.store.root, join(d.store.root, "missing"), "changed-owner", {
      maxAttempts: 1,
      orphanLockAttempts: 1,
      now: () => 60_001,
      remove: () => {
        throw new Error("locked");
      },
      afterOrphanLockRename: (stale) => writeFileSync(stale, JSON.stringify({ pid: 999998, startTime: 2, at: 0 })),
    });
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(join(reviews, "orphan-sandboxes.txt"))).toBe(false);
  });
});
