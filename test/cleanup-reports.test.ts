import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyCleanup, cleanupRoots, planCleanup } from "../src/cleanup.ts";
import { NOW, aged, dir, failing, file, home } from "./cleanup-fixtures.ts";

describe("reports cleanup", () => {
  test("goes by age, by one big file, and never inside the last seven days", () => {
    const h = home();
    const reports = cleanupRoots(h).reports;
    mkdirSync(reports, { recursive: true });
    const oldDir = dir(reports, "old-dir", 40);
    const recent = dir(reports, "recent", 20);
    const git = dir(reports, ".git", 40);
    const oldBig = file(reports, "old-big.bin", 10, 1000);
    const sixDayBig = file(reports, "six-day-big.bin", 6, 1000);
    const sevenDayBig = file(reports, "seven-day-big.bin", 7, 1000);
    const freshBig = file(reports, "fresh-big.bin", 2, 1000);
    const plainOld = file(reports, "plain.md", 40, 10);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW, maxReportBytes: 500 });
    const byPath = new Map(plan.entries.map((e) => [e.path, e]));
    expect([...byPath.keys()].sort()).toEqual([oldDir, oldBig, sevenDayBig, plainOld].sort());
    expect(byPath.get(oldBig)!.reason).toBe("size");
    expect(byPath.get(sevenDayBig)!.reason).toBe("size");
    expect(byPath.get(oldDir)!.reason).toBe("age");
    expect(byPath.has(sixDayBig)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(git)).toBe(true);
    expect(existsSync(freshBig)).toBe(true);
  });

  test("keeps an old directory when a descendant is inside the seven-day floor", () => {
    const h = home();
    const reports = cleanupRoots(h).reports;
    mkdirSync(reports, { recursive: true });
    const oldDir = join(reports, "old-with-fresh");
    mkdirSync(oldDir, { recursive: true });
    const fresh = file(oldDir, "nested-fresh.md", 2, 10);
    aged(oldDir, 40);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW, maxReportBytes: 500 });
    expect(plan.entries.map((e) => e.path)).not.toContain(oldDir);
    expect(plan.entries.map((e) => e.path)).not.toContain(fresh);
    const out = applyCleanup(plan, { stateDir: join(h, "state"), now: NOW });
    expect(out.removed).toEqual([]);
    expect(existsSync(fresh)).toBe(true);
  });

  test("selects a nested file over the cap without deleting its directory", () => {
    const h = home();
    const reports = cleanupRoots(h).reports;
    mkdirSync(reports, { recursive: true });
    const container = dir(reports, "container", 20);
    const big = file(container, "nested-big.bin", 9, 1000);
    aged(container, 20);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW, maxReportBytes: 500 });
    const byPath = new Map(plan.entries.map((e) => [e.path, e]));
    expect([...byPath.keys()]).toEqual([big]);
    expect(byPath.get(big)!.reason).toBe("size");
    const out = applyCleanup(plan, { stateDir: join(h, "state"), now: NOW });
    expect(out.removed.map((e) => e.path)).toEqual([big]);
    expect(existsSync(big)).toBe(false);
    expect(existsSync(container)).toBe(true);
  });

  test("records an unreadable root and still scans the other roots", () => {
    const h = home();
    const roots = cleanupRoots(h);
    const old = dir(join(h, "tmp"), "old", 9);
    const reports = join(h, "reports");
    mkdirSync(reports, { recursive: true });
    const plan = planCleanup({
      roots,
      now: NOW,
      io: {
        readdir: (path) => {
          if (path === reports) throw failing("EACCES");
          return readdirSync(path);
        },
      },
    });
    expect(plan.entries.map((e) => e.path)).toEqual([old]);
    expect(plan.failures).toEqual([{ path: reports, error: expect.stringContaining("EACCES") }]);
  });

  test("keeps an unreadable entry, surfaces the error and still plans the rest", () => {
    const h = home();
    const roots = cleanupRoots(h);
    const broken = dir(join(h, "tmp"), "broken", 9);
    const good = dir(join(h, "tmp"), "good", 9);
    const plan = planCleanup({
      roots,
      now: NOW,
      io: {
        readdir: (path) => {
          if (path === broken) throw failing("EACCES");
          return readdirSync(path);
        },
      },
    });
    expect(plan.entries.map((e) => e.path)).toEqual([good]);
    expect(plan.kept).toBe(1);
    expect(plan.failures).toEqual([{ path: broken, error: expect.stringContaining("EACCES") }]);
    const out = applyCleanup(plan, { stateDir: join(h, "state"), now: NOW });
    expect(out.removed.map((e) => e.path)).toEqual([good]);
    expect(out.failed.map((f) => f.path)).toEqual([broken]);
    expect(existsSync(broken)).toBe(true);
    expect(existsSync(good)).toBe(false);
  });

  test("silently skips a vanished entry and a missing or non-directory root", () => {
    const h = home();
    const tmp = join(h, "tmp");
    mkdirSync(tmp, { recursive: true });
    const real = dir(tmp, "real", 9);
    const plan = planCleanup({
      roots: { scratch: [tmp], reports: tmp },
      now: NOW,
      io: { readdir: (path) => (path === tmp ? ["ghost", "real"] : readdirSync(path)) },
    });
    expect(plan.entries.map((e) => e.path)).toEqual([real]);
    expect(plan.failures).toEqual([]);
    expect(planCleanup({ roots: { scratch: [], reports: join(h, "missing") }, now: NOW }).failures).toEqual([]);
    const notDir = join(h, "not-a-dir");
    writeFileSync(notDir, "x");
    expect(planCleanup({ roots: { scratch: [], reports: notDir }, now: NOW }).failures).toEqual([]);
  });

  test("does not follow symlinks into a report directory", () => {
    const h = home();
    const reports = cleanupRoots(h).reports;
    mkdirSync(reports, { recursive: true });
    const linked = dir(reports, "linked", 20);
    const outside = join(h, "outside");
    mkdirSync(outside, { recursive: true });
    const bigOutside = file(outside, "outside-big.bin", 0, 10);
    symlinkSync(outside, join(linked, "link"), process.platform === "win32" ? "junction" : "dir");
    aged(outside, 9);
    aged(bigOutside, 9);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW, maxReportBytes: 500 });
    expect(plan.entries).toEqual([]);
    expect(plan.failures).toEqual([]);
    expect(existsSync(bigOutside)).toBe(true);
  });

  test("selects every nested file over the cap individually", () => {
    const h = home();
    const reports = cleanupRoots(h).reports;
    mkdirSync(reports, { recursive: true });
    const container = dir(reports, "container", 20);
    const first = file(container, "first.bin", 9, 1000);
    const second = file(container, "second.bin", 9, 1200);
    aged(container, 20);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW, maxReportBytes: 500 });
    expect(plan.entries.map((e) => e.path).sort()).toEqual([first, second].sort());
    expect(plan.entries.every((e) => e.reason === "size")).toBe(true);
    const out = applyCleanup(plan, { stateDir: join(h, "state"), now: NOW });
    expect(out.removed.map((e) => e.path).sort()).toEqual([first, second].sort());
    expect(existsSync(container)).toBe(true);
  });

  test("removes an old oversized file even when a larger fresh file sits beside it", () => {
    const h = home();
    const reports = cleanupRoots(h).reports;
    mkdirSync(reports, { recursive: true });
    const container = dir(reports, "container", 20);
    const freshHuge = file(container, "fresh-huge.bin", 2, 5000);
    const oldOver = file(container, "old-over.bin", 10, 1000);
    aged(container, 20);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW, maxReportBytes: 500 });
    expect(plan.entries.map((e) => e.path)).toEqual([oldOver]);
    expect(plan.entries[0]!.reason).toBe("size");
    const out = applyCleanup(plan, { stateDir: join(h, "state"), now: NOW });
    expect(out.removed.map((e) => e.path)).toEqual([oldOver]);
    expect(existsSync(oldOver)).toBe(false);
    expect(existsSync(freshHuge)).toBe(true);
    expect(existsSync(container)).toBe(true);
  });
});
