import { describe, expect, test } from "bun:test";
import { WEDGE_SILENT_MS, judgeWedge, worktreeChildren } from "../src/lane-wedge.ts";
import { defaultDeps } from "../src/harness.ts";
import { laneTranscript } from "../src/lane-transcript.ts";
import { projectDirName } from "../src/lead-swap-target.ts";
import { parseCim, type Proc } from "../src/lead-process-list.ts";
import type { Probe } from "../src/runtime/types.ts";
import type { Lane } from "../src/store-types.ts";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NOW = 1_000_000_000;
const probe = (over: Partial<Probe> = {}): Probe => ({
  status: "working",
  agent: "omo",
  shellInFront: false,
  foreground: [{ name: "omo", argv: ["omo"], pid: 101 }],
  ...over,
});
const signals = (over: Partial<Parameters<typeof judgeWedge>[1]> = {}) => ({
  now: NOW,
  status: "working" as const,
  screen: "screen-a",
  turn: 1,
  transcriptAt: NOW - WEDGE_SILENT_MS,
  children: 0,
  ...over,
});

describe("the three-condition wedge verdict", () => {
  test("a transcript silent for the window, no child process and a frozen pane turn is wedged once", () => {
    const frozen = { movedAt: NOW - WEDGE_SILENT_MS, screen: "screen-a", turn: 1 };
    const first = judgeWedge(frozen, signals());
    expect(first.wedged).toBe(true);
    expect(first.alert).toBe(true);
    expect(first.detail).toContain(`transcript silent ${WEDGE_SILENT_MS / 60_000} min`);
    expect(first.detail).toContain("no worktree child process");
    expect(first.detail).toContain("pane turn frozen");
    expect(first.state?.alertedAt).toBe(NOW);

    const again = judgeWedge(first.state, signals({ now: NOW + 60_000 }));
    expect(again.wedged).toBe(true);
    expect(again.alert).toBe(false);
    expect(again.state?.alertedAt).toBe(NOW);
  });

  test("any one condition missing means no wedge and clears a previous alert", () => {
    const alerted = { movedAt: NOW - WEDGE_SILENT_MS, screen: "screen-a", turn: 1, alertedAt: NOW };
    expect(judgeWedge(alerted, signals({ children: 1 })).wedged).toBe(false);
    expect(judgeWedge(alerted, signals({ children: undefined })).wedged).toBe(false);
    expect(judgeWedge(alerted, signals({ transcriptAt: NOW - 60_000 })).wedged).toBe(false);
    expect(judgeWedge(alerted, signals({ transcriptAt: undefined })).wedged).toBe(false);
    expect(judgeWedge(alerted, signals({ status: "idle" })).wedged).toBe(false);
    expect(judgeWedge(alerted, signals({ screen: undefined })).wedged).toBe(false);
    const broken = judgeWedge(alerted, signals({ children: 1 }));
    expect(broken.state?.alertedAt).toBeUndefined();
    expect(broken.state?.movedAt).toBe(alerted.movedAt);
  });

  test("a pane turn or screen that changes restarts the frozen clock", () => {
    const prev = { movedAt: NOW - WEDGE_SILENT_MS, screen: "screen-a", turn: 1 };
    const movedTurn = judgeWedge(prev, signals({ turn: 2 }));
    expect(movedTurn.wedged).toBe(false);
    expect(movedTurn.state?.movedAt).toBe(NOW);
    const movedScreen = judgeWedge(prev, signals({ screen: "screen-b" }));
    expect(movedScreen.wedged).toBe(false);
    expect(movedScreen.state?.movedAt).toBe(NOW);
    const firstLook = judgeWedge(undefined, signals());
    expect(firstLook.wedged).toBe(false);
    expect(firstLook.state).toEqual({ movedAt: NOW, screen: "screen-a", turn: 1 });
  });
});

describe("worktree child processes", () => {
  const table: Proc[] = [
    { pid: 100, command: "powershell" },
    { pid: 101, command: "C:/Users/USER/.bun/bin/omo.exe", parent: 100 },
    { pid: 102, command: 'node "C:/x/omo-ai/bin/omo.js" "prompt"', parent: 101 },
    { pid: 103, command: "C:/Users/USER/.bun/bin/bun.exe senpi/dist/bundle/cli.js", parent: 102 },
  ];

  test("the agent's own engine stack is not a child process", () => {
    expect(worktreeChildren(table, probe())).toEqual({ ok: true, children: [] });
  });

  test("a tool process below the engine is a worktree child process", () => {
    const withTool = [...table, { pid: 104, command: "bun.exe test ./test/", parent: 103 }];
    const check = worktreeChildren(withTool, probe());
    expect(check.ok).toBe(true);
    expect(check.ok ? check.children.map((p) => p.pid) : []).toEqual([104]);
  });

  test("an unreadable process table or pane process id is doubt, never an empty worktree", () => {
    expect(worktreeChildren(undefined, probe()).ok).toBe(false);
    const bare: Probe = { status: "working", shellInFront: false };
    expect(worktreeChildren(table, bare).ok).toBe(false);
  });

  test("a process table that lacks the pane root process, or failed to parse, is doubt", () => {
    const partial: Proc[] = [{ pid: 102, command: "node C:/x/omo-ai/bin/omo.js", parent: 101 }];
    expect(worktreeChildren(partial, probe())).toEqual({ ok: false, why: "pane process not in table" });
    const failed = parseCim("not json");
    expect(failed).toBeUndefined();
    expect(worktreeChildren(failed, probe()).ok).toBe(false);
  });
});

describe("the lane transcript lookup", () => {
  const root = mkdtempSync(join(tmpdir(), "dori-wedge-"));
  const cwd = join(root, "worktree");
  const lane = (key: string): Lane => ({
    key,
    sessionRef: { runtime: "hc", id: "t1" },
    paneId: "t1",
    tabId: "",
    brief: join(root, "brief.md"),
    cwd,
    worktree: cwd,
    status: "working",
    createdAt: NOW,
    lastActivityAt: NOW,
    nudges: 0,
    log: [],
  });
  const dir = join(root, "sessions", projectDirName(cwd));
  mkdirSync(dir, { recursive: true });
  const write = (name: string, key: string, cwdHeader: string, mtime: number) => {
    const path = join(dir, name);
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "session", cwd: cwdHeader }),
        JSON.stringify({ type: "message", message: { role: "user", content: `Your lane key is ${key}.` } }),
        "",
      ].join("\n"),
    );
    utimesSync(path, mtime / 1000, mtime / 1000);
    return path;
  };

  test("picks the lane's own transcript by header cwd and lane key, newest first", () => {
    const other = write("aa.jsonl", "another-lane", cwd, NOW + 5000);
    const own = write("zz.jsonl", "my-lane", cwd, NOW);
    expect(laneTranscript(join(root, "sessions"), lane("my-lane"))).toEqual({ path: own, mtimeMs: NOW });
    expect(laneTranscript(join(root, "sessions"), lane("missing"))).toBeUndefined();
    expect(
      laneTranscript(join(root, "sessions"), { ...lane("other"), key: "other", worktree: join(root, "else") }),
    ).toBeUndefined();
    rmSync(other, { force: true });
    rmSync(own, { force: true });
  });

  test("a remote lane has no local transcript to read", () => {
    expect(laneTranscript(join(root, "sessions"), { ...lane("my-lane"), machine: "macbox" })).toBeUndefined();
  });

  test("a prefix lane key does not match a longer lane key transcript", () => {
    const longer = write("prefix-long.jsonl", "foo-2", cwd, NOW + 5000);
    const own = write("prefix-own.jsonl", "foo", cwd, NOW);
    expect(laneTranscript(join(root, "sessions"), lane("foo"))).toEqual({ path: own, mtimeMs: NOW });
    expect(laneTranscript(join(root, "sessions"), lane("foo-2"))).toEqual({ path: longer, mtimeMs: NOW + 5000 });
    rmSync(longer, { force: true });
    rmSync(own, { force: true });
  });
});

describe("the transcript root dependency", () => {
  test("defaultDeps honors DORI_OMO_SESSIONS", () => {
    const saved = process.env["DORI_OMO_SESSIONS"];
    const custom = join(tmpdir(), "dori-custom-omo-sessions");
    process.env["DORI_OMO_SESSIONS"] = custom;
    try {
      expect(defaultDeps().omoSessions).toBe(custom);
    } finally {
      if (saved === undefined) delete process.env["DORI_OMO_SESSIONS"];
      else process.env["DORI_OMO_SESSIONS"] = saved;
    }
  });
});
