import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordOrphan } from "../src/review-sandbox-orphans.ts";
import { sweepReviewSandboxOrphans } from "../src/review-sandbox.ts";
import { setup } from "./harness-setup.ts";

describe("append-only orphan journal", () => {
  test("skips a torn final line", () => {
    const { d } = setup();
    const file = join(d.store.root, "state", "reviews", "orphan-sandboxes.txt");
    mkdirSync(join(d.store.root, "state", "reviews"), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ path: "one", job: "a", at: 1, error: "busy" })}\n{"path":`);
    const result = sweepReviewSandboxOrphans(d.store.root, { remove: () => {} });
    expect(result).toEqual({ attempted: 1, removed: 1, remaining: 0 });
    expect(existsSync(file)).toBe(true);
  });

  test("concurrent appenders lose no complete record", async () => {
    const { d } = setup();
    const moduleUrl = new URL("../src/review-sandbox-orphans.ts", import.meta.url).href;
    const children = ["a", "b"].map((job) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { recordOrphan } = await import(${JSON.stringify(moduleUrl)}); recordOrphan(${JSON.stringify(d.store.root)}, { path: ${JSON.stringify(job)}, job: ${JSON.stringify(job)}, at: 1, error: "busy" });`,
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true },
      ),
    );
    await Promise.all(children.map((child) => child.exited));
    const result = sweepReviewSandboxOrphans(d.store.root, { remove: () => {} });
    expect(result.attempted).toBe(2);
  });

  test("deduplicates a fallback record imported into the primary journal", () => {
    const { d } = setup();
    const record = { path: "one", job: "a", at: 1, error: "busy" };
    const reviews = join(d.store.root, "state", "reviews");
    mkdirSync(join(reviews, "orphans"), { recursive: true });
    const line = `${JSON.stringify(record)}\n`;
    writeFileSync(join(reviews, "orphan-sandboxes.txt"), line);
    writeFileSync(join(reviews, "orphans", "orphan-1.jsonl"), line);
    expect(sweepReviewSandboxOrphans(d.store.root, { remove: () => {} })).toEqual({
      attempted: 1,
      removed: 1,
      remaining: 0,
    });
  });

  test("keeps an orphan appended after the sweep read", () => {
    const { d } = setup();
    recordOrphan(d.store.root, { path: "old", job: "old", at: 1, error: "busy" });
    let appended = false;
    const first = sweepReviewSandboxOrphans(d.store.root, {
      remove: () => {
        if (!appended) {
          appended = true;
          recordOrphan(d.store.root, { path: "fresh", job: "fresh", at: 2, error: "busy" });
        }
      },
    });
    const second = sweepReviewSandboxOrphans(d.store.root, { remove: () => {} });
    expect(first).toEqual({ attempted: 1, removed: 1, remaining: 0 });
    expect(second).toEqual({ attempted: 1, removed: 1, remaining: 0 });
  });
});
