import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  leadSessionPointerPath,
  readLeadSession,
  recordOpenedLeadSession,
  resolveLeadSession,
  resolveResumeSession,
  writeLeadSession,
} from "../src/lead-session.ts";
import { projectDirName } from "../src/lead-swap-target.ts";
import { tempDir } from "./temp-registry.ts";

const home = (): string => tempDir("dori-lead-session-");
const sessionRoot = (): string => tempDir("dori-lead-session-files-");
const sessionFile = (root: string, cwd: string, name: string, mtime: number): string => {
  const dir = join(root, projectDirName(cwd));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, '{"type":"session"}\n');
  utimesSync(path, new Date(mtime), new Date(mtime));
  return path;
};

describe("lead session pointer", () => {
  test("write/read round-trips ref, session and at", () => {
    const h = home();
    writeLeadSession(h, { runtime: "hc", id: "t1" }, "/s/a.jsonl", 123);
    expect(readLeadSession(h)).toEqual({ ref: "hc:t1", session: "/s/a.jsonl", at: 123 });
    expect(leadSessionPointerPath(h)).toBe(join(h, "state", "lead-session.json"));
  });

  test("a matching pointer wins; another lead's pointer does not fall back", () => {
    const h = home();
    const root = sessionRoot();
    const newer = sessionFile(root, "/w", "new.jsonl", 2_000);
    writeLeadSession(h, { runtime: "herdr", id: "w1:p1" }, "/s/other.jsonl", 1);
    expect(
      resolveLeadSession(h, { runtime: "hc", id: "t1" }, "/w", { sessionsRoot: root, now: 100_000 }),
    ).toBeUndefined();
    writeLeadSession(h, { runtime: "hc", id: "t1" }, newer, 1);
    expect(resolveLeadSession(h, { runtime: "hc", id: "t1" }, "/w", { sessionsRoot: root, now: 100_000 })).toBe(newer);
  });

  test("a pointer whose file vanished falls back to newestSession", () => {
    const h = home();
    const root = sessionRoot();
    const real = sessionFile(root, "/w", "real.jsonl", 2_000);
    writeLeadSession(h, { runtime: "hc", id: "t1" }, "/gone/session.jsonl", 1);
    expect(resolveLeadSession(h, { runtime: "hc", id: "t1" }, "/w", { sessionsRoot: root, now: 100_000 })).toBe(real);
  });

  test("resolveResumeSession uses the pointer even when no lead ref is registered", () => {
    const h = home();
    const kept = join(sessionRoot(), "kept.jsonl");
    writeFileSync(kept, '{"type":"session"}\n');
    writeLeadSession(h, { runtime: "herdr", id: "w1:p1" }, kept, 1);
    expect(resolveResumeSession(h, undefined, "/w")).toBe(kept);
  });
});

describe("recording a session after a lead pane opens", () => {
  test("a transcript written since the pane opened becomes the pointer", async () => {
    const h = home();
    const root = sessionRoot();
    const cwd = "/w";
    const path = sessionFile(root, cwd, "new.jsonl", 5_000);
    const got = await recordOpenedLeadSession(h, { runtime: "herdr", id: "w1:p2" }, cwd, 4_000, {
      sessionsRoot: root,
      now: 6_000,
      sleep: async () => {},
    });
    expect(got).toBe(path);
    expect(readLeadSession(h)).toEqual({ ref: "w1:p2", session: path, at: 6_000 });
  });

  test("an older transcript never becomes the pointer", async () => {
    const h = home();
    const root = sessionRoot();
    sessionFile(root, "/w", "old.jsonl", 1_000);
    let sleeps = 0;
    const got = await recordOpenedLeadSession(h, { runtime: "herdr", id: "w1:p2" }, "/w", 50_000, {
      sessionsRoot: root,
      now: 60_000,
      attempts: 2,
      sleep: async () => {
        sleeps += 1;
      },
    });
    expect(got).toBeUndefined();
    expect(readLeadSession(h)).toBeUndefined();
    expect(sleeps).toBe(1);
  });

  test("a missing transcript directory is polled until it appears", async () => {
    const h = home();
    const root = sessionRoot();
    let sleeps = 0;
    let session: string | undefined;
    const got = await recordOpenedLeadSession(h, { runtime: "hc", id: "t1" }, "/w", 1, {
      sessionsRoot: root,
      attempts: 3,
      sleep: async () => {
        sleeps += 1;
        session = sessionFile(root, "/w", "late.jsonl", 2_000);
      },
    });
    expect(got).toBe(session);
    expect(readLeadSession(h)).toMatchObject({ ref: "hc:t1", session });
    expect(sleeps).toBe(1);
  });

  test("a file even slightly older than openedAt is never recorded", async () => {
    const h = home();
    const root = sessionRoot();
    sessionFile(root, "/w", "before.jsonl", 3_000);
    const got = await recordOpenedLeadSession(h, { runtime: "herdr", id: "w1:p2" }, "/w", 4_000, {
      sessionsRoot: root,
      now: 5_000,
      attempts: 1,
      sleep: async () => {},
    });
    expect(got).toBeUndefined();
    expect(readLeadSession(h)).toBeUndefined();
  });

  test("an excluded newest file yields the next attributable transcript", async () => {
    const h = home();
    const root = sessionRoot();
    const old = sessionFile(root, "/w", "old.jsonl", 5_000);
    const fresh = sessionFile(root, "/w", "fresh.jsonl", 4_000);
    const got = await recordOpenedLeadSession(h, { runtime: "herdr", id: "w1:p2" }, "/w", 3_000, {
      sessionsRoot: root,
      now: 6_000,
      attempts: 1,
      exclude: [old],
      sleep: async () => {},
    });
    expect(got).toBe(fresh);
    expect(readLeadSession(h)).toMatchObject({ ref: "w1:p2", session: fresh });
  });
});
