import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_EXEC_ALLOW,
  allowMatch,
  execAllowPath,
  isExecFailure,
  parseExecAllow,
  parseExecAnswer,
  parseExecRequest,
  readExecAllow,
  runAllowed,
} from "../src/link-exec.ts";
import { Refusal } from "../src/refusal.ts";

const homes: string[] = [];
const home = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "dori-exec-"));
  homes.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fixture = resolve(import.meta.dir, "fixtures/link-exec-run.ts");

describe("exec request", () => {
  test("a request carries id, command, argv and an optional absolute cwd", () => {
    expect(parseExecRequest({ id: "r1", command: "dori", argv: ["status"] })).toEqual({
      id: "r1",
      command: "dori",
      argv: ["status"],
    });
    expect(parseExecRequest({ id: "r1", command: "dori", argv: [], cwd: "/tmp" })).toEqual({
      id: "r1",
      command: "dori",
      argv: [],
      cwd: "/tmp",
    });
  });

  test("a malformed request is refused", () => {
    for (const bad of [
      null,
      [],
      {},
      { id: "", command: "dori", argv: [] },
      { id: "r", command: "", argv: [] },
      { id: "r", command: "dori", argv: [1] },
      { id: "r", command: "dori", argv: [], cwd: "relative" },
    ])
      expect(() => parseExecRequest(bad)).toThrow(Refusal);
  });
});

describe("allowlist", () => {
  test("the default allows the dori binary; a config adds commands and argv prefixes", () => {
    expect(DEFAULT_EXEC_ALLOW).toEqual([{ command: "dori" }]);
    const entries = parseExecAllow({ allow: ["dori", { command: "bun", prefix: [fixture] }] }, "link-exec.json");
    expect(entries).toEqual([{ command: "dori" }, { command: "bun", prefix: [fixture] }]);
    expect(allowMatch(entries, "bun", [fixture, "1"])).toEqual({ command: "bun", prefix: [fixture] });
    expect(allowMatch(entries, "bun", ["-e", "x"])).toBeUndefined();
    expect(allowMatch(entries, "definitely-not-installed-xyz", [])).toBeUndefined();
  });

  test("a missing file uses the default and a malformed file names itself", () => {
    const dir = home();
    expect(readExecAllow(dir)).toEqual(DEFAULT_EXEC_ALLOW);
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(execAllowPath(dir), JSON.stringify({ allow: [{ command: "bun", prefix: [fixture] }] }));
    expect(readExecAllow(dir)).toEqual([{ command: "bun", prefix: [fixture] }]);
    writeFileSync(execAllowPath(dir), "{ nope");
    expect(() => readExecAllow(dir)).toThrow(execAllowPath(dir));
  });

  test("an entry with a non-string prefix or no allow array is refused", () => {
    expect(() => parseExecAllow({ allow: [{ command: "bun", prefix: [1] }] }, "x")).toThrow("prefix");
    expect(() => parseExecAllow({ nope: [] }, "x")).toThrow("allow array");
  });
});

describe("exec reply", () => {
  test("a success reply carries the exit code and both streams; an error reply carries the message", () => {
    const ok = parseExecAnswer({ id: "r1", exitCode: 7, stdout: "out", stderr: "err" });
    expect(isExecFailure(ok)).toBe(false);
    const bad = parseExecAnswer({ id: "r1", error: "command not allowed: rm" });
    expect(isExecFailure(bad)).toBe(true);
    expect(() => parseExecAnswer({ id: "r1", exitCode: "7", stdout: "", stderr: "" })).toThrow(Refusal);
    expect(() => parseExecAnswer({ id: 1, error: "x" })).toThrow(Refusal);
  });
});

describe("running an allowed command", () => {
  test("stdout, stderr and the exit code come back unchanged", async () => {
    const entry = { command: process.execPath, prefix: [fixture] };
    const result = await runAllowed(entry, {
      id: "r1",
      command: process.execPath,
      argv: [fixture, "7", "hello", "boom"],
    });
    expect(result).toEqual({ exitCode: 7, stdout: "hello", stderr: "boom" });
  });

  test("an allowlisted binary with a different argv prefix is not a match", () => {
    const entries = [{ command: process.execPath, prefix: [fixture] }];
    expect(allowMatch(entries, process.execPath, [fixture, "1"])).toEqual(entries[0]);
    expect(allowMatch(entries, process.execPath, ["-e", "1"])).toBeUndefined();
  });
});
