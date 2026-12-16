import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../src/cli-args.ts";
import { runCleanup } from "../src/cli-cleanup.ts";
import { applyCleanup, cleanupRoots, planCleanup } from "../src/cleanup.ts";
import { runDutyCleanup } from "../src/duty-cleanup.ts";
import { dutyTick } from "../src/duty.ts";
import { DAY, NOW, aged, captured, dir, home, lane } from "./cleanup-fixtures.ts";
import { setup } from "./harness-setup.ts";

describe("scratch cleanup", () => {
  test("keeps a fresh entry and removes one past the window", () => {
    const h = home();
    const roots = cleanupRoots(h);
    const fresh = dir(join(h, "tmp"), "fresh", 0.5);
    const old = dir(join(h, "tmp"), "old", 5);
    const plan = planCleanup({ roots, now: NOW });
    expect(plan.entries.map((e) => e.path)).toEqual([old]);
    expect(plan.kept).toBe(1);
    const out = applyCleanup(plan, { stateDir: join(h, "state"), now: NOW });
    expect(out.removed.map((e) => e.path)).toEqual([old]);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  test("keeps every open lane's key, worktree and cwd, and removes a closed lane's old scratch", () => {
    const h = home();
    const roots = cleanupRoots(h);
    const cache = roots.scratch[2]!;
    mkdirSync(cache, { recursive: true });
    const byKey = dir(cache, "live-lane", 10);
    const byReadyKey = dir(cache, "ready-lane", 10);
    const worktree = dir(join(h, "tmp"), "tree", 10);
    const cwd = dir(join(h, ".scratch"), "cwd", 10);
    const closed = dir(cache, "closed-lane", 10);
    const lanes = [
      lane("live-lane", "working", { worktree, cwd }),
      lane("ready-lane", "ready"),
      lane("closed-lane", "done"),
    ];
    const paths = planCleanup({ roots, lanes, now: NOW }).entries.map((e) => e.path);
    expect(paths).toContain(closed);
    expect(paths).not.toContain(byKey);
    expect(paths).not.toContain(byReadyKey);
    expect(paths).not.toContain(worktree);
    expect(paths).not.toContain(cwd);
  });

  test("removes an old unguarded entry under .scratch", () => {
    const h = home();
    const stale = dir(join(h, ".scratch"), "stale", 6);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW });
    expect(plan.entries.map((e) => e.path)).toEqual([stale]);
  });

  test("keeps a broad open cwd from guarding every scratch entry while protecting a containing worktree", () => {
    const h = home();
    const tmp = join(h, "tmp");
    const old = dir(tmp, "old", 9);
    const clone = dir(tmp, "clone", 9);
    const worktree = join(clone, "wt");
    mkdirSync(worktree, { recursive: true });
    aged(clone, 9);
    const lanes = [
      lane("broad", "working", { cwd: h, worktree: join(h, "worktrees", "broad") }),
      lane("nested", "working", { cwd: h, worktree }),
    ];
    const paths = planCleanup({ roots: cleanupRoots(h), lanes, now: NOW }).entries.map((e) => e.path);
    expect(paths).toContain(old);
    expect(paths).not.toContain(clone);
    expect(paths).not.toContain(worktree);
  });
});

describe("the command", () => {
  test("is a dry run by default: it prints the plan, deletes nothing and writes no manifest", () => {
    const { w, d } = setup();
    w.clock = NOW;
    const scratch = join(d.store.root, "tmp");
    mkdirSync(scratch, { recursive: true });
    const old = dir(scratch, "old", 10);
    const lines = captured(() => runCleanup(d, parse(["cleanup"])));
    expect(lines.some((l) => l.startsWith("WOULD REMOVE") && l.includes(old))).toBe(true);
    expect(lines.at(-1)).toContain("CLEANUP dry_run entries=1");
    expect(existsSync(old)).toBe(true);
    expect(existsSync(join(d.store.root, "state", "cleanup"))).toBe(false);
  });

  test("--apply records the manifest before deleting, and a second run changes nothing", () => {
    const { w, d } = setup();
    w.clock = NOW;
    const scratch = join(d.store.root, "tmp");
    mkdirSync(scratch, { recursive: true });
    const old = dir(scratch, "old", 10);
    captured(() => runCleanup(d, parse(["cleanup", "--apply"])));
    expect(existsSync(old)).toBe(false);
    const manifest = join(d.store.root, "state", "cleanup", "2026-12-15.json");
    const text = readFileSync(manifest, "utf8");
    expect(JSON.parse(text).entries.map((e: { path: string }) => e.path)).toEqual([old]);
    const second = captured(() => runCleanup(d, parse(["cleanup", "--apply"])));
    expect(second.at(-1)).toContain("CLEANUP applied entries=0");
    expect(readFileSync(manifest, "utf8")).toBe(text);
  });

  test("a removal that fails is reported and the rest of the sweep continues", () => {
    const h = home();
    const bad = dir(join(h, "tmp"), "bad", 9);
    const good = dir(join(h, "tmp"), "good", 9);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW });
    const out = applyCleanup(plan, {
      stateDir: join(h, "state"),
      now: NOW,
      rm: (path) => {
        if (path === bad) throw new Error("locked");
        rmSync(path, { recursive: true, force: true });
      },
    });
    expect(out.removed.map((e) => e.path)).toEqual([good]);
    expect(out.failed.map((f) => f.path)).toEqual([bad]);
    expect(existsSync(bad)).toBe(true);
    expect(existsSync(good)).toBe(false);
  });

  test("writes the manifest before the first removal", () => {
    const h = home();
    const old = dir(join(h, "tmp"), "old", 9);
    const manifest = join(h, "state", "cleanup", "2026-12-15.json");
    let listed: string[] | undefined;
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW });
    const out = applyCleanup(plan, {
      stateDir: join(h, "state"),
      now: NOW,
      rm: (path) => {
        listed = JSON.parse(readFileSync(manifest, "utf8")).entries.map((e: { path: string }) => e.path);
        rmSync(path, { recursive: true, force: true });
      },
    });
    expect(listed).toEqual([old]);
    expect(out.removed.map((e) => e.path)).toEqual([old]);
    expect(existsSync(manifest)).toBe(true);
  });

  test("--days and --reports-days override the default windows", () => {
    const { w, d } = setup();
    w.clock = NOW;
    const tmp = join(d.store.root, "tmp");
    mkdirSync(tmp, { recursive: true });
    const recent = dir(tmp, "two-days", 2);
    const reports = join(d.store.root, "reports");
    mkdirSync(reports, { recursive: true });
    const report = dir(reports, "ten-days", 10);
    const defaults = captured(() => runCleanup(d, parse(["cleanup"])));
    expect(defaults.at(-1)).toContain("entries=0 removed=0");
    expect(defaults.at(-1)).toContain("scratch_days=3 reports_days=30");
    const lines = captured(() => runCleanup(d, parse(["cleanup", "--days", "1", "--reports-days", "5"])));
    expect(lines.some((l) => l.startsWith("WOULD REMOVE") && l.includes(recent))).toBe(true);
    expect(lines.some((l) => l.startsWith("WOULD REMOVE") && l.includes(report))).toBe(true);
    expect(lines.at(-1)).toContain("entries=2 removed=0");
    expect(lines.at(-1)).toContain("scratch_days=1 reports_days=5");
  });

  test("refuses invalid or conflicting cleanup flags", () => {
    const { d } = setup();
    expect(() => runCleanup(d, parse(["cleanup", "--days", "-1"]))).toThrow(
      "--days must be a number of days, 0 or more",
    );
    expect(() => runCleanup(d, parse(["cleanup", "--days", "nope"]))).toThrow(
      "--days must be a number of days, 0 or more",
    );
    expect(() => runCleanup(d, parse(["cleanup", "--reports-days", "abc"]))).toThrow(
      "--reports-days must be a number of days, 0 or more",
    );
    expect(() => runCleanup(d, parse(["cleanup", "--apply", "--dry-run"]))).toThrow(
      "give --apply or --dry-run, not both",
    );
  });
});

describe("the duty pass", () => {
  test("applies once a day, reports what it removed, and starts again the next day", () => {
    const { w, d } = setup();
    w.clock = NOW;
    const scratch = join(d.store.root, "tmp");
    mkdirSync(scratch, { recursive: true });
    const old = dir(scratch, "old", 10);
    expect(runDutyCleanup(d)).toEqual({ action: "cleanup", detail: expect.stringContaining("1 item") });
    expect(existsSync(old)).toBe(false);
    expect(runDutyCleanup(d)).toBeUndefined();
    const next = dir(scratch, "next", 10);
    w.clock += DAY;
    expect(runDutyCleanup(d)).toEqual({ action: "cleanup", detail: expect.stringContaining("1 item") });
    expect(existsSync(next)).toBe(false);
  });

  test("dutyTick applies the cleanup once and emits a cleanup event", async () => {
    const { w, d } = setup();
    w.clock = NOW;
    const scratch = join(d.store.root, "tmp");
    mkdirSync(scratch, { recursive: true });
    const old = dir(scratch, "old", 10);
    const first = await dutyTick(d);
    expect(first).toContainEqual({ action: "cleanup", detail: expect.stringContaining("1 item") });
    expect(existsSync(old)).toBe(false);
    const second = await dutyTick(d);
    expect(second.some((e) => e.action === "cleanup")).toBe(false);
  });
});
