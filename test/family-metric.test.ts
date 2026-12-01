import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeFamilyMetrics, formatFamilyMetrics } from "../scripts/family-metric.ts";

const ROOT = resolve(import.meta.dir, "..");
const MIN = 60_000;
const DAY = 86_400_000;
const START = Date.parse("2026-11-01T00:00:00.000Z");

const home = (): string => {
  const root = mkdtempSync(join(tmpdir(), "dori-family-metric-"));
  mkdirSync(join(root, "lanes"));
  mkdirSync(join(root, "receipts"));
  return root;
};

const lane = (
  root: string,
  key: string,
  model: string | undefined,
  createdAt: number,
  ready?: number,
  addendum?: string,
): void => {
  const record = {
    key,
    createdAt,
    ...(model === undefined ? {} : { model }),
    ...(addendum === undefined ? {} : { addendum }),
    ...(ready === undefined ? {} : { final: { at: ready } }),
  };
  writeFileSync(join(root, "lanes", `${key}.json`), JSON.stringify(record));
};

const receipt = (root: string, key: string, sha: string, verdict: string, at: number): void => {
  writeFileSync(
    join(root, "receipts", `lane_${key}@${sha}.json`),
    JSON.stringify({ lane: key, tip: sha, verdict, at }),
  );
};

const byFamily = (root: string, from?: string, to?: string) =>
  Object.fromEntries(
    computeFamilyMetrics({ root, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }).map(
      (row) => [row.family, row],
    ),
  );

const fixture = (): string => {
  const root = home();
  lane(root, "a", "opencode-go/deepseek-v4.1-flash", START, START + 40 * MIN, "deepseek");
  lane(root, "b", "opencode-go/deepseek-v4.1-flash", START + DAY, START + DAY + 60 * MIN, "deepseek");
  lane(root, "c", "glm-5.3-flash", START + 2 * DAY, undefined, "glm");
  lane(root, "d", "acme/mystery-1", START + 3 * DAY, START + 3 * DAY + 30 * MIN);
  receipt(root, "a", "a".repeat(40), "BLOCK", START + 10 * MIN);
  receipt(root, "a", "b".repeat(40), "reviewer_timeout", START + 15 * MIN);
  receipt(root, "a", "c".repeat(40), "CLEAR", START + 20 * MIN);
  receipt(root, "b", "d".repeat(40), "CLEAR", START + DAY + 15 * MIN);
  receipt(root, "c", "e".repeat(40), "BLOCK", START + 2 * DAY + 5 * MIN);
  receipt(root, "d", "f".repeat(40), "CLEAR", START + 3 * DAY + 10 * MIN);
  return root;
};

describe("family metric", () => {
  test("fixture: tuned lanes group by the addendum; unknown lanes stay separate", () => {
    const by = byFamily(fixture());
    expect(by["deepseek"]!.lanes).toBe(2);
    expect(by["deepseek"]!.roundsToClear).toBe(2);
    expect(by["deepseek"]!.blocks).toBe(1);
    expect(by["deepseek"]!.failedGates).toBe(1);
    expect(by["deepseek"]!.medianDurationMs).toBe(50 * MIN);
    expect(by["glm"]!.lanes).toBe(1);
    expect(by["glm"]!.roundsToClear).toBeUndefined();
    expect(by["glm"]!.blocks).toBe(1);
    expect(by["glm"]!.failedGates).toBe(0);
    expect(by["glm"]!.medianDurationMs).toBeUndefined();
    expect(by["unknown"]!.lanes).toBe(1);
    expect(by["unknown"]!.roundsToClear).toBe(1);
    expect(by["unknown"]!.medianDurationMs).toBe(30 * MIN);
  });

  test("a date range filters lanes and receipts by start and receipt time", () => {
    const by = byFamily(fixture(), "2026-11-02", "2026-11-03");
    expect(by["deepseek"]!.lanes).toBe(1);
    expect(by["deepseek"]!.roundsToClear).toBe(1);
    expect(by["deepseek"]!.medianDurationMs).toBe(60 * MIN);
    expect(by["glm"]!.lanes).toBe(1);
    expect(by["unknown"]).toBeUndefined();
  });

  test("an older home's state/lanes records with ISO times still count", () => {
    const root = home();
    mkdirSync(join(root, "state", "lanes"), { recursive: true });
    writeFileSync(
      join(root, "state", "lanes", "old.json"),
      JSON.stringify({
        key: "old",
        model: "glm-5.3-flash",
        openedAt: "2026-11-05T00:00:00.000Z",
        claim: { at: "2026-11-05T01:00:00.000Z" },
      }),
    );
    const by = byFamily(root);
    expect(by["unknown"]!.lanes).toBe(1);
    expect(by["unknown"]!.medianDurationMs).toBe(60 * MIN);
    expect(by["glm"]).toBeUndefined();
  });

  test("the current lanes directory wins over a duplicate key in state/lanes", () => {
    const root = home();
    mkdirSync(join(root, "state", "lanes"), { recursive: true });
    writeFileSync(
      join(root, "state", "lanes", "same.json"),
      JSON.stringify({ key: "same", model: "glm-5.3-flash", createdAt: START }),
    );
    lane(root, "same", undefined, START, undefined, "deepseek");
    const by = byFamily(root);
    expect(by["deepseek"]!.lanes).toBe(1);
    expect(by["glm"]).toBeUndefined();
  });

  test("legacy-only keys are ignored once current records exist", () => {
    const root = home();
    mkdirSync(join(root, "state", "lanes"), { recursive: true });
    writeFileSync(
      join(root, "state", "lanes", "legacy.json"),
      JSON.stringify({ key: "legacy", model: "glm-5.3-flash", addendum: "glm", createdAt: START }),
    );
    lane(root, "current", undefined, START);
    const by = byFamily(root);
    expect(by["unknown"]!.lanes).toBe(1);
    expect(by["glm"]).toBeUndefined();
  });

  test("receipts before a restarted lane's start never join the new run", () => {
    const root = home();
    lane(root, "restarted", "opencode-go/deepseek-v4.1-flash", START, START + 60 * MIN, "deepseek");
    receipt(root, "restarted", "a".repeat(40), "CLEAR", START - 10 * MIN);
    receipt(root, "restarted", "b".repeat(40), "BLOCK", START + 10 * MIN);
    receipt(root, "restarted", "c".repeat(40), "CLEAR", START + 20 * MIN);
    const by = byFamily(root);
    expect(by["deepseek"]!.lanes).toBe(1);
    expect(by["deepseek"]!.roundsToClear).toBe(2);
    expect(by["deepseek"]!.blocks).toBe(1);
  });

  test("the CLI prints the fixture table", async () => {
    const root = fixture();
    const proc = Bun.spawn(
      [
        process.execPath,
        join(ROOT, "scripts", "family-metric.ts"),
        "--root",
        root,
        "--from",
        "2026-11-01",
        "--to",
        "2026-11-04",
      ],
      { windowsHide: true, stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toContain("roundsToClear");
    expect(out).toMatch(/deepseek\s+2\s+2\s+1\s+1\s+50m/);
    expect(out).toMatch(/glm\s+1\s+-\s+1\s+0\s+-/);
    expect(out).toMatch(/unknown\s+1\s+1\s+0\s+0\s+30m/);
    expect(formatFamilyMetrics(computeFamilyMetrics({ root }))).toContain("unknown");
  });
});
