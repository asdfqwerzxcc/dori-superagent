import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliInvocation, olderThanMs, pruneTemp, STALE_MS } from "../scripts/prune-test-temp.ts";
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
    const sweep = pruneTemp({ dir, staleMs: STALE_MS });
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
    const dry = pruneTemp({ dir, staleMs: olderThanMs(0), dryRun: true });
    expect([...dry.removed].toSorted()).toEqual(["dori-now-000000", "omo-stats-now-000000"]);
    expect(existsSync(one)).toBe(true);
    expect(existsSync(two)).toBe(true);
    const real = pruneTemp({ dir, staleMs: olderThanMs(0) });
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
    const sweep = pruneTemp({ dir });
    expect(sweep.removed).toEqual(["dori-old-111111"]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test("the CLI refuses a sub-24h window on the real temp dir, and allows it with --dir", () => {
    expect(() => cliInvocation(["--older-than", "0"])).toThrow(/refusing/);
    expect(() => cliInvocation(["--older-than", "1"])).toThrow(/refusing/);
    expect(cliInvocation(["--older-than", "0", "--dir", "/scratch/x"]).dir).toBe("/scratch/x");
    expect(cliInvocation([]).hours).toBe(24);
  });
});

describe("the registry is drained between files", () => {
  test("two sequential tests leave zero dori-test-* behind", async () => {
    const { log } = await runProbe("clean");
    expect(log).toBe("opened true\nnext-test-sees false\n");
  });
});
