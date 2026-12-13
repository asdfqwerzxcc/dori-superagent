import { describe, expect, test } from "bun:test";
import { judgeShells } from "../src/ghost-judge.ts";
import type { ProcNode } from "../src/process-tree.ts";

const NOW = 10_000_000;
const OLD = NOW - 30 * 60_000;

const node = (pid: number, exe: string, parent?: number): ProcNode =>
  parent === undefined ? { pid, exe } : { pid, parent, exe };

const starts = (times: Record<number, number | null>) => (pid: number) => times[pid] ?? null;

const judge = (
  nodes: readonly ProcNode[],
  opts: {
    live?: Record<number, string>;
    ended?: Record<number, { id: string; reason?: string; createdAt?: number }>;
    startedAt?: Record<number, number | null>;
    self?: number;
    clock?: number;
    graceMs?: number;
  } = {},
) =>
  judgeShells({
    nodes,
    live: new Map(Object.entries(opts.live ?? {}).map(([pid, id]) => [Number(pid), id])),
    ended: new Map(Object.entries(opts.ended ?? {}).map(([pid, record]) => [Number(pid), record])),
    self: opts.self ?? 1,
    startedAt: starts({ 5000: OLD, 5001: OLD, 5002: OLD, ...opts.startedAt }),
    now: opts.clock ?? NOW,
    ...(opts.graceMs === undefined ? {} : { graceMs: opts.graceMs }),
  });

const verdict = (verdicts: ReturnType<typeof judge>, pid: number) => verdicts.find((v) => v.pid === pid);

describe("ghost shells: which shell is a ghost", () => {
  test("a childless old shell under an hc core with no record is a ghost", () => {
    const verdicts = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)]);
    expect(verdict(verdicts, 5001)).toEqual({
      kind: "ghost",
      pid: 5001,
      core: 5000,
      why: "no terminal record in this core",
      started: OLD,
    });
  });

  test("a shell a live terminal names is kept, even when old and childless: the lead, duty, lanes and reviewers live there", () => {
    const verdicts = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)], { live: { 5001: "t34" } });
    expect(verdict(verdicts, 5001)).toEqual({ kind: "kept", pid: 5001, why: "live terminal t34" });
  });

  test("a shell inside a live terminal's subtree is kept: a tool call's own shell is not a ghost", () => {
    const verdicts = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000), node(5002, "bash", 5001)], {
      live: { 5001: "t34" },
    });
    expect(verdict(verdicts, 5002)).toEqual({ kind: "kept", pid: 5002, why: "inside a live terminal" });
  });

  test("a shell with a child is kept: work below it is never a ghost's", () => {
    const verdicts = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000), node(5002, "bun.exe", 5001)]);
    expect(verdict(verdicts, 5001)).toEqual({ kind: "kept", pid: 5001, why: "work running under it" });
  });

  test("a shell younger than the grace, or a core younger than it, is kept", () => {
    const young = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)], {
      startedAt: { 5001: NOW - 1_000 },
    });
    expect(verdict(young, 5001)?.kind).toBe("kept");
    const youngCore = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)], {
      startedAt: { 5000: NOW - 1_000 },
    });
    expect(verdict(youngCore, 5001)?.kind).toBe("kept");
  });

  test("a shell under herdr's own server is not a candidate: those panes are a person's", () => {
    const verdicts = judge([node(4000, "herdr.exe"), node(4001, "powershell.exe", 4000)]);
    expect(verdicts).toEqual([]);
  });

  test("a finished terminal's live shell is a ghost, and the record names it", () => {
    const verdicts = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)], {
      ended: { 5001: { id: "t9", reason: "killed", createdAt: OLD } },
    });
    expect(verdict(verdicts, 5001)).toEqual({
      kind: "ghost",
      pid: 5001,
      core: 5000,
      why: "finished terminal t9 (killed)",
      started: OLD,
    });
  });

  test("a finished record whose number the OS reused is doubt and is kept", () => {
    const verdicts = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)], {
      ended: { 5001: { id: "t9", reason: "killed", createdAt: OLD - 10 * 60_000 } },
    });
    expect(verdict(verdicts, 5001)).toEqual({ kind: "kept", pid: 5001, why: "pid reused since terminal t9 ended" });
  });

  test("an unreadable start time is doubt and is kept", () => {
    const verdicts = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)], {
      startedAt: { 5001: null },
    });
    expect(verdict(verdicts, 5001)).toEqual({ kind: "kept", pid: 5001, why: "start time unreadable" });
  });

  test("the sweep's own shell is never a target", () => {
    const verdicts = judge([node(5000, "hc.exe"), node(5001, "powershell.exe", 5000)], {
      self: 5001,
      live: {},
    });
    expect(verdict(verdicts, 5001)).toEqual({ kind: "kept", pid: 5001, why: "the sweep's own shell" });
  });

  test("a shell whose core already exited is not a candidate", () => {
    const verdicts = judge([node(5001, "powershell.exe", 5000)]);
    expect(verdicts).toEqual([]);
  });
});
