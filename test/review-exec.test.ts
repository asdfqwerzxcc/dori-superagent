import { describe, expect, test } from "bun:test";
import { pidAlive } from "../src/process-identity.ts";
import { execReview, MAX_REVIEW_TIMEOUT_MS, reviewTimeoutFromEnv, timeoutReason } from "../src/review-exec.ts";
import { type Exec, spawnExec } from "../src/runtime/exec.ts";

const never = (): Promise<never> => new Promise(() => {});

/** A bounded wait for a killed process to disappear; kept out of the test body so the testing rule sees a helper. */
async function waitForExit(pid: number | undefined): Promise<void> {
  for (let i = 0; i < 20 && pid !== undefined && pidAlive(pid); i++) await Bun.sleep(50);
}

const quiet = { label: "reviewer", progressMs: 10, onProgress: () => {} };

describe("execReview stops what it started", () => {
  test("a real sleeping reviewer is gone after the deadline", async () => {
    let spawned: { readonly pid?: number; kill(): void } | undefined;
    const exec: Exec = (cmd, argv, options) =>
      spawnExec(cmd, argv, {
        ...options,
        onSpawn: (p) => {
          spawned = p;
          options?.onSpawn?.(p);
        },
      });
    const out = await execReview(exec, process.execPath, ["-e", "setTimeout(() => {}, 60000)"], undefined, {
      timeoutMs: 300,
      ...quiet,
    });
    expect(out).toMatchObject({ kind: "timeout", spawned: true, killed: true });
    const pid = spawned?.pid;
    expect(pid).toBeDefined();
    await waitForExit(pid);
    expect(pid !== undefined && pidAlive(pid)).toBe(false);
  });

  test("a process without a pid is stopped through its kill handle", async () => {
    let killed = false;
    const exec: Exec = (_cmd, _argv, options) => {
      options?.onSpawn?.({
        kill: () => {
          killed = true;
        },
      });
      return never();
    };
    const out = await execReview(exec, "reviewer", [], undefined, { timeoutMs: 40, ...quiet });
    expect(out).toMatchObject({ kind: "timeout", spawned: true, killed: true });
    expect(killed).toBe(true);
  });

  test("a tree kill that throws still resolves the timeout and falls back to the direct kill", async () => {
    let direct = false;
    const exec: Exec = (_cmd, _argv, options) => {
      options?.onSpawn?.({
        pid: 424_242,
        kill: () => {
          direct = true;
        },
      });
      return never();
    };
    const out = await execReview(exec, "reviewer", [], undefined, {
      timeoutMs: 40,
      ...quiet,
      killTree: () => {
        throw new Error("taskkill exploded");
      },
    });
    expect(out).toMatchObject({ kind: "timeout", spawned: true, killed: true });
    expect(direct).toBe(true);
  });

  test("a kill that fails is reported as not killed, not claimed", async () => {
    const exec: Exec = (_cmd, _argv, options) => {
      options?.onSpawn?.({
        pid: 424_243,
        kill: () => {
          throw new Error("denied");
        },
      });
      return never();
    };
    const out = await execReview(exec, "reviewer", [], undefined, {
      timeoutMs: 40,
      ...quiet,
      killTree: () => ({ ok: false }),
    });
    if (out.kind !== "timeout") throw new Error("expected a timeout");
    expect(out.killed).toBe(false);
    expect(timeoutReason("primary reviewer", out, 600_000, 0)).toContain("the kill failed, so it may still be running");
  });

  test("an exhausted deadline spawns nothing and says so", async () => {
    let called = false;
    const exec: Exec = () => {
      called = true;
      return never();
    };
    const out = await execReview(exec, "reviewer", [], undefined, { timeoutMs: 0, ...quiet });
    expect(called).toBe(false);
    if (out.kind !== "timeout") throw new Error("expected a timeout");
    expect(out).toMatchObject({ spawned: false, reported: false, killed: false, elapsedMs: 0, bytes: 0 });
    expect(timeoutReason("fallback reviewer (m)", out, 1000, 0)).toContain(
      "already exhausted before the fallback reviewer (m) started",
    );
  });

  test("a reviewer that never reports a process is not called killed", async () => {
    const exec: Exec = () => never();
    const out = await execReview(exec, "reviewer", [], undefined, { timeoutMs: 40, ...quiet });
    if (out.kind !== "timeout") throw new Error("expected a timeout");
    expect(out).toMatchObject({ spawned: true, reported: false, killed: false });
    expect(timeoutReason("primary reviewer", out, 600_000, 0)).toContain("before reporting a process");
  });

  test("the deadline kills the reviewer and the child it spawned", async () => {
    let reviewerPid: number | undefined;
    let childPid: number | undefined;
    let captured = "";
    const exec: Exec = (cmd, argv, options) =>
      spawnExec(cmd, argv, {
        ...options,
        onSpawn: (p) => {
          reviewerPid = p.pid;
          options?.onSpawn?.(p);
        },
      });
    const script =
      'const c = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], ' +
      '{ stdio: ["ignore", "ignore", "ignore"], windowsHide: true }); ' +
      'console.log("CHILD=" + c.pid); setTimeout(() => {}, 60000);';
    const out = await execReview(
      exec,
      process.execPath,
      ["-e", script],
      {
        group: true,
        onStdout: (chunk) => {
          captured += chunk;
          const raw = /CHILD=(\d+)/.exec(captured)?.[1];
          const id = raw === undefined ? undefined : Number(raw);
          if (id !== undefined && Number.isInteger(id)) childPid = id;
        },
      },
      { timeoutMs: 2500, ...quiet },
    );
    expect(out).toMatchObject({ kind: "timeout", killed: true });
    expect(reviewerPid).toBeDefined();
    expect(childPid).toBeDefined();
    await waitForExit(reviewerPid);
    await waitForExit(childPid);
    expect(reviewerPid !== undefined && pidAlive(reviewerPid)).toBe(false);
    expect(childPid !== undefined && pidAlive(childPid)).toBe(false);
  });

  test("a throwing output or progress sink does not leak the reviewer", async () => {
    let pid: number | undefined;
    const exec: Exec = (cmd, argv, options) =>
      spawnExec(cmd, argv, {
        ...options,
        onSpawn: (p) => {
          pid = p.pid;
          options?.onSpawn?.(p);
        },
      });
    const out = await execReview(
      exec,
      process.execPath,
      ["-e", "console.log('noise'); setTimeout(() => {}, 60000)"],
      {
        group: true,
        onStdout: () => {
          throw new Error("sink failed");
        },
      },
      {
        label: "reviewer",
        timeoutMs: 1200,
        progressMs: 10,
        onProgress: () => {
          throw new Error("progress failed");
        },
      },
    );
    expect(out).toMatchObject({ kind: "timeout", killed: true });
    await waitForExit(pid);
    expect(pid !== undefined && pidAlive(pid)).toBe(false);
  });

  test("an exec that rejects after spawning stops the reviewer", async () => {
    let treeStopped = false;
    let direct = false;
    const exec: Exec = (_cmd, _argv, options) => {
      options?.onSpawn?.({
        pid: 424_244,
        kill: () => {
          direct = true;
        },
      });
      return Promise.reject(new Error("pump failed"));
    };
    await expect(
      execReview(exec, "reviewer", [], undefined, {
        timeoutMs: 500,
        ...quiet,
        killTree: () => {
          treeStopped = true;
          return { ok: false };
        },
      }),
    ).rejects.toThrow("pump failed");
    expect(treeStopped).toBe(true);
    expect(direct).toBe(true);
  });

  test("an oversized timeout env is clamped to the timer maximum", () => {
    expect(reviewTimeoutFromEnv({ DORI_REVIEW_TIMEOUT_MS: String(MAX_REVIEW_TIMEOUT_MS + 1) })).toBe(
      MAX_REVIEW_TIMEOUT_MS,
    );
    expect(reviewTimeoutFromEnv({ DORI_REVIEW_TIMEOUT_MS: "60000" })).toBe(60_000);
  });
});
