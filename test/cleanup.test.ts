import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "../src/cli-args.ts";
import { runCleanup } from "../src/cli-cleanup.ts";
import { REPORT_KEEP_DAYS, applyCleanup, cleanupRoots, planCleanup } from "../src/cleanup.ts";
import { runDutyCleanup } from "../src/duty-cleanup.ts";
import type { Lane } from "../src/store-types.ts";
import { setup } from "./harness-setup.ts";
import { tempDir } from "./temp-registry.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 15, 12);
const home = (): string => {
  const h = join(tempDir("cleanup-"), ".dori");
  mkdirSync(h, { recursive: true });
  return h;
};
const aged = (path: string, days: number): string => {
  const when = new Date(NOW - days * DAY);
  utimesSync(path, when, when);
  return path;
};
const dir = (parent: string, name: string, days: number): string => {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  return aged(path, days);
};
const file = (parent: string, name: string, days: number, bytes = 0): string => {
  const path = join(parent, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes));
  return aged(path, days);
};
const lane = (key: string, status: Lane["status"], tree: Partial<Lane> = {}): Lane => ({
  key,
  sessionRef: { runtime: "herdr", id: `w1:p${key.length}` },
  paneId: `w1:p${key.length}`,
  tabId: "w1:t1",
  brief: join("/briefs", `${key}.md`),
  cwd: "/work",
  status,
  createdAt: NOW,
  lastActivityAt: NOW,
  nudges: 0,
  log: [],
  ...tree,
});
const captured = (run: () => number): string[] => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => {
    lines.push(a.join(" "));
  };
  try {
    run();
    return lines;
  } finally {
    console.log = log;
  }
};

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
});

describe("reports cleanup", () => {
  test("goes by age, by one big file, and never inside the last seven days", () => {
    const h = home();
    const reports = cleanupRoots(h).reports;
    mkdirSync(reports, { recursive: true });
    const oldDir = dir(reports, "old-dir", 40);
    const recent = dir(reports, "recent", 20);
    const git = dir(reports, ".git", 40);
    const oldBig = file(reports, "old-big.bin", 10, 1000);
    const freshBig = file(reports, "fresh-big.bin", 2, 1000);
    const plainOld = file(reports, "plain.md", 40, 10);
    const plan = planCleanup({ roots: cleanupRoots(h), now: NOW, maxReportBytes: 500 });
    const byPath = new Map(plan.entries.map((e) => [e.path, e]));
    expect([...byPath.keys()].sort()).toEqual([oldDir, oldBig, plainOld].sort());
    expect(byPath.get(oldBig)!.reason).toBe("size");
    expect(byPath.get(oldDir)!.reason).toBe("age");
    expect(REPORT_KEEP_DAYS).toBe(7);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(git)).toBe(true);
    expect(existsSync(freshBig)).toBe(true);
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
});
