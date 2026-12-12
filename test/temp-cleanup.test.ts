import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_AGE_MS, osTempName, pruneDir } from "../src/test-tmp.ts";
import { runTestTmp } from "../src/cli-test-tmp.ts";
import { parse } from "../src/cli-args.ts";
import { setup } from "./harness-setup.ts";
import { tempDir } from "./temp-registry.ts";

const probe = join(import.meta.dir, "fixtures/temp-cleanup-probe.ts");

// A child bun process runs the probe under the same preload as the suite; the parent reads what each test saw.
const runProbe = async (mode: string): Promise<{ code: number; log: string }> => {
  const log = join(tempDir("dori-probe-log-"), "probe.log");
  writeFileSync(log, "");
  const proc = Bun.spawn([process.execPath, "test", probe], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, TEMP_PROBE_MODE: mode, TEMP_PROBE_LOG: log },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [code] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, log: readFileSync(log, "utf8") };
};

let firstStore = "";

describe("a test's temp directories are removed when it ends", () => {
  test("a directory one test opens is gone for the next test", async () => {
    const { code, log } = await runProbe("clean");
    expect(log).toBe("opened true\nnext-test-sees false\n");
    expect(code).toBe(0);
  });

  test("setup() opens a store, and stores left by earlier tests are gone", () => {
    const { d } = setup();
    firstStore = d.store.root;
    expect(existsSync(firstStore)).toBe(true);
  });

  test("the previous test's store is gone on disk", () => {
    expect(firstStore).toContain("dori-test-");
    expect(existsSync(firstStore)).toBe(false);
  });

  test("a test that throws still removes its directory", async () => {
    const { code, log } = await runProbe("throws");
    expect(log).toBe("opened true\nnext-test-sees false\nthrows-opened true\nafter-throw-sees false\n");
    expect(code).not.toBe(0);
  });
});

describe("the sweeper removes only stale dori-* and omo-stats-* entries", () => {
  const aged = (dir: string, name: string, hours: number): string => {
    const path = join(dir, name);
    mkdirSync(path);
    const when = new Date(Date.now() - hours * 60 * 60 * 1000);
    utimesSync(path, when, when);
    return path;
  };

  test("a 25h-old entry goes and a 1h-old one stays, with other prefixes untouched", () => {
    const root = tempDir("dori-sweep-");
    const dir = join(root, "temp");
    mkdirSync(dir);
    const stale = aged(dir, "dori-stale-000000", 25);
    const stats = aged(dir, "omo-stats-stale-000000", 25);
    const fresh = aged(dir, "dori-fresh-000000", 1);
    const other = aged(dir, "not-ours-000000", 25);
    const sweep = pruneDir({ dir, names: osTempName });
    expect([...sweep.removed].toSorted()).toEqual(["dori-stale-000000", "omo-stats-stale-000000"]);
    expect(sweep.kept).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(stats)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  test("--older-than 0 removes every prefixed entry, and --dry-run removes none", () => {
    const root = tempDir("dori-sweep0-");
    const dir = join(root, "temp");
    mkdirSync(dir);
    const one = aged(dir, "dori-now-000000", 0);
    const two = aged(dir, "omo-stats-now-000000", 0);
    const dry = pruneDir({ dir, olderThanMs: 0, dryRun: true, names: osTempName });
    expect([...dry.removed].toSorted()).toEqual(["dori-now-000000", "omo-stats-now-000000"]);
    expect(existsSync(one)).toBe(true);
    expect(existsSync(two)).toBe(true);
    const real = pruneDir({ dir, olderThanMs: 0, names: osTempName });
    expect(real.removed.length).toBe(2);
    expect(existsSync(one)).toBe(false);
    expect(existsSync(two)).toBe(false);
  });

  test("a scratch acceptance: one 25h-old and one 1h-old planted entry, only the old one goes", () => {
    const root = tempDir("dori-accept-");
    const dir = join(root, "temp");
    mkdirSync(dir);
    const stale = aged(dir, "dori-old-111111", 25);
    const fresh = aged(dir, "dori-young-111111", 1);
    const sweep = pruneDir({ dir, names: osTempName });
    expect(sweep.removed).toEqual(["dori-old-111111"]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test("the CLI refuses a sub-24h window on the shared root, and allows it with --dir", () => {
    const saved = process.env["DORI_TEST_TMP"];
    delete process.env["DORI_TEST_TMP"];
    try {
      expect(() => runTestTmp(parse(["test-tmp", "prune", "--older-than", "0"]), "prune")).toThrow(/refusing/);
      expect(() => runTestTmp(parse(["test-tmp", "prune", "--older-than", "1"]), "prune")).toThrow(/refusing/);
    } finally {
      if (saved === undefined) delete process.env["DORI_TEST_TMP"];
      else process.env["DORI_TEST_TMP"] = saved;
    }
    const scratch = tempDir("dori-cli-scratch-");
    const os = tempDir("dori-cli-os-");
    process.env["DORI_TEST_TMP"] = scratch;
    try {
      expect(runTestTmp(parse(["test-tmp", "prune", "--older-than", "0", "--dir", os]), "prune")).toBe(0);
    } finally {
      if (saved === undefined) delete process.env["DORI_TEST_TMP"];
      else process.env["DORI_TEST_TMP"] = saved;
    }
    expect(DEFAULT_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe("the registry is drained between files", () => {
  test("two sequential tests leave zero dori-test-* behind", async () => {
    const { log } = await runProbe("clean");
    expect(log).toBe("opened true\nnext-test-sees false\n");
  });
});
