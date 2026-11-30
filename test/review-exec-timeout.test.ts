import { describe, expect, test } from "bun:test";
import { execReview, timeoutReason } from "../src/review-exec.ts";
import type { Exec } from "../src/runtime/exec.ts";

const quiet = { label: "reviewer", progressMs: 10, onProgress: () => {} };
const rejectAfter = (ms: number): Promise<never> =>
  new Promise((_, reject) => setTimeout(() => reject(new Error("pump failed")), ms));

describe("timeout outcome", () => {
  test("an exec that rejects during the kill grace does not claim a kill", async () => {
    const exec: Exec = (_cmd, _argv, options) => {
      options?.onSpawn?.({
        pid: 424_245,
        kill: () => {
          throw new Error("denied");
        },
      });
      return rejectAfter(80);
    };
    const out = await execReview(exec, "reviewer", [], undefined, {
      timeoutMs: 40,
      ...quiet,
      killTree: () => ({ ok: false, why: "access denied" }),
    });
    if (out.kind !== "timeout") throw new Error("expected a timeout");
    expect(out.killed).toBe(false);
    expect(out.exited).toBe(false);
    expect(timeoutReason("primary reviewer", out, 600_000, 0)).toContain("may still be running");
  });
});
