import { expect, test } from "bun:test";
import { coreOwned, killRecordedCore, killSnapshotTree } from "./hc-e2e-cleanup.ts";

test("a reused pid is never killed", () => {
  const killed: number[] = [];
  const core = { pid: 4242, startedAt: 1_000 };
  const fired = killRecordedCore(core, { readStart: () => 2_000, kill: (pid) => killed.push(pid) });
  expect(fired).toBe(false);
  expect(killed).toEqual([]);
});

test("an unreadable start time leaves the core alone", () => {
  const killed: number[] = [];
  const recordUnreadable = killRecordedCore(
    { pid: 4242, startedAt: null },
    { readStart: () => 1_000, kill: (pid) => killed.push(pid) },
  );
  const nowUnreadable = killRecordedCore(
    { pid: 4242, startedAt: 1_000 },
    { readStart: () => null, kill: (pid) => killed.push(pid) },
  );
  expect(recordUnreadable).toBe(false);
  expect(nowUnreadable).toBe(false);
  expect(killed).toEqual([]);
});

test("only the same pid and the very start time recorded kills the core", () => {
  const killed: number[] = [];
  const fired = killRecordedCore(
    { pid: 4242, startedAt: 1_000 },
    { readStart: () => 1_000, kill: (pid) => killed.push(pid) },
  );
  expect(fired).toBe(true);
  expect(killed).toEqual([4242]);
  expect(coreOwned({ pid: 4242, startedAt: 1_000 }, () => 1_000)).toBe(true);
  expect(coreOwned({ pid: 4242, startedAt: 1_000 }, () => 1_001)).toBe(false);
  expect(coreOwned({ pid: 4242, startedAt: null }, () => 1_000)).toBe(false);
});

const tree = [
  { pid: 100, ppid: 1, startedAt: 1_000 },
  { pid: 200, ppid: 100, startedAt: 2_000 },
  { pid: 300, ppid: 100, startedAt: 3_000 },
];

test("a descendant whose start time differs from the snapshot is not killed and is reported", () => {
  const killed: number[] = [];
  const seen = new Map([
    [200, 2_000],
    [300, 9_999],
  ]);
  const result = killSnapshotTree(tree, 100, {
    alive: () => true,
    started: (pid) => seen.get(pid) ?? null,
    kill: (pid) => killed.push(pid),
  });
  expect(result).toEqual({ killed: 1, left: 1 });
  expect(killed).toEqual([200]);
  expect(killed).not.toContain(100);
});

test("an unreadable descendant start time is left alone and reported", () => {
  const killed: number[] = [];
  const result = killSnapshotTree(tree, 100, {
    alive: () => true,
    started: () => null,
    kill: (pid) => killed.push(pid),
  });
  expect(result).toEqual({ killed: 0, left: 2 });
  expect(killed).toEqual([]);
});

test("a descendant that already exited is neither killed nor reported", () => {
  const killed: number[] = [];
  const result = killSnapshotTree(tree, 100, {
    alive: (pid) => pid === 200,
    started: (pid) => (pid === 200 ? 2_000 : 9_999),
    kill: (pid) => killed.push(pid),
  });
  expect(result).toEqual({ killed: 1, left: 0 });
  expect(killed).toEqual([200]);
});
