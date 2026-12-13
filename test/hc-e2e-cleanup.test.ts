import { expect, test } from "bun:test";
import { coreOwned, killRecordedCore } from "./hc-e2e-cleanup.ts";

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
