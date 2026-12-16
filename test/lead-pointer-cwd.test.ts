import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearLeadSession, ensureUpCwd, leadPointerCwd, writeLeadSession } from "../src/lead-session.ts";
import { refText } from "../src/refs.ts";
import { href } from "./fake.ts";
import { tempDir } from "./temp-registry.ts";

const writeSession = (home: string, header: string, ref = href("w1:p1")): string => {
  const dir = join(home, "sessions");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "lead.jsonl");
  writeFileSync(path, `${header}\n`);
  writeLeadSession(home, ref, path);
  writeFileSync(join(home, "roles.json"), JSON.stringify({ lead: refText(ref) }));
  return path;
};

describe("ensure-up recovery cwd", () => {
  test("uses the recorded lead session's header cwd when no override env is set", () => {
    const home = tempDir("up-cwd-");
    const project = tempDir("up-project-");
    writeSession(home, JSON.stringify({ type: "session", cwd: project }));
    expect(leadPointerCwd(home)).toBe(project);
    expect(ensureUpCwd(home, {})).toBe(project);
    expect(ensureUpCwd(home, { DORI_UP_CWD: "/explicit" })).toBe("/explicit");
  });

  test("falls back to home when there is no pointer or its session header has no cwd", () => {
    const home = tempDir("up-cwd-");
    expect(leadPointerCwd(home)).toBeUndefined();
    expect(ensureUpCwd(home, {})).toBe(homedir());
    writeSession(home, JSON.stringify({ type: "session" }));
    expect(leadPointerCwd(home)).toBeUndefined();
    expect(ensureUpCwd(home, {})).toBe(homedir());
    clearLeadSession(home);
    expect(leadPointerCwd(home)).toBeUndefined();
  });

  test("falls back to home when the recorded cwd no longer exists or is not a directory", () => {
    const home = tempDir("up-cwd-");
    const missing = join(tempDir("up-project-"), "gone");
    writeSession(home, JSON.stringify({ type: "session", cwd: missing }));
    expect(leadPointerCwd(home)).toBe(missing);
    expect(ensureUpCwd(home, {})).toBe(homedir());
    const file = join(tempDir("up-project-"), "file.txt");
    writeFileSync(file, "x");
    writeSession(home, JSON.stringify({ type: "session", cwd: file }));
    expect(ensureUpCwd(home, {})).toBe(homedir());
    writeSession(home, JSON.stringify({ type: "session", cwd: "bad\u0000path" }));
    expect(() => ensureUpCwd(home, {})).not.toThrow();
    expect(ensureUpCwd(home, {})).toBe(homedir());
  });

  test("ignores a pointer whose ref differs from the registered lead's ref", () => {
    const home = tempDir("up-cwd-");
    const staleCwd = tempDir("up-stale-");
    writeSession(home, JSON.stringify({ type: "session", cwd: staleCwd }), href("w1:p9"));
    writeFileSync(join(home, "roles.json"), JSON.stringify({ lead: refText(href("w1:p2")) }));
    expect(leadPointerCwd(home)).toBeUndefined();
    expect(ensureUpCwd(home, {})).toBe(homedir());
  });
});
