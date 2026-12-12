import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "../src/cli-args.ts";
import { runTestTmp } from "../src/cli-test-tmp.ts";
import {
  DEFAULT_AGE_MS,
  DORI_HOME_RELATIVE_ROOT,
  openRun,
  osTempName,
  parseAge,
  pruneDir,
  remoteTestTmp,
  testTmpRoot,
} from "../src/test-tmp.ts";
import { tempDir, tempRunDir } from "./temp-registry.ts";

const home = "/home/someone";
const env = (patch: Record<string, string>): NodeJS.ProcessEnv => ({ DORI_HOME: join(home, ".dori"), ...patch });

const withRoot = <T>(root: string, run: () => T): T => {
  const saved = process.env["DORI_TEST_TMP"];
  process.env["DORI_TEST_TMP"] = root;
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env["DORI_TEST_TMP"];
    else process.env["DORI_TEST_TMP"] = saved;
  }
};

const withoutRoot = <T>(run: () => T): T => {
  const saved = process.env["DORI_TEST_TMP"];
  delete process.env["DORI_TEST_TMP"];
  try {
    return run();
  } finally {
    process.env["DORI_TEST_TMP"] = saved;
  }
};

const aged = (dir: string, name: string, hours: number): string => {
  const path = join(dir, name);
  mkdirSync(path);
  const when = new Date(Date.now() - hours * 60 * 60 * 1000);
  utimesSync(path, when, when);
  return path;
};

const captured = (run: () => number): string[] => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => {
    lines.push(a.join(" "));
  };
  try {
    run();
    return lines;
  } finally {
    console.log = log;
  }
};

describe("one root for every test directory", () => {
  test("defaults to <DORI_HOME>/state/test-tmp", () => {
    expect(testTmpRoot(env({}), home)).toBe(join(home, ".dori", "state", "test-tmp"));
    expect(testTmpRoot({ DORI_HOME: "/srv/dori" }, home)).toBe(join("/srv/dori", "state", "test-tmp"));
  });

  test("DORI_TEST_TMP is absolute or taken under DORI_HOME", () => {
    expect(testTmpRoot(env({ DORI_TEST_TMP: "/scratch/t" }), home)).toBe("/scratch/t");
    expect(testTmpRoot(env({ DORI_TEST_TMP: "scratch/t" }), home)).toBe(join(home, ".dori", "scratch", "t"));
    expect(testTmpRoot({ DORI_HOME: "/srv/dori", DORI_TEST_TMP: "scratch/t" }, home)).toBe(
      join("/srv/dori", "scratch", "t"),
    );
  });

  test("every directory this test opens is under that root and never the OS temp dir", () => {
    const dir = tempDir();
    expect(dir.startsWith(testTmpRoot())).toBe(true);
    expect(tempRunDir().startsWith(testTmpRoot())).toBe(true);
    expect(process.env["TEMP"]).toBe(tempRunDir());
    expect(process.env["DORI_TEST_TMP"]).toBe(testTmpRoot());
  });
});

describe("a run owns one <suite>-<runId> directory", () => {
  test("the name is the suite and the start time in base 36", () => {
    const root = tempDir("dori-runs-");
    const dir = openRun("bun", { root, now: 1_797_000_000_000 });
    expect(dir).toBe(join(root, `bun-${(1_797_000_000_000).toString(36)}`));
    expect(existsSync(dir)).toBe(true);
  });

  test("two runs started in the same millisecond never share a directory", () => {
    const root = tempDir("dori-runs-");
    const first = openRun("bun", { root, now: 1_797_000_000_000 });
    const second = openRun("bun", { root, now: 1_797_000_000_000 });
    expect(second).not.toBe(first);
    expect(basename(second)).toBe(`${basename(first)}-1`);
  });
});

describe("remote lanes get the same relative DORI_HOME path", () => {
  test("the default root is forwarded as a DORI_HOME-relative path, in remote separators", () => {
    const relative = remoteTestTmp(env({}), home);
    expect(relative).toBe(DORI_HOME_RELATIVE_ROOT.split("\\").join("/"));
    expect(relative).toBe("state/test-tmp");
    expect(remoteTestTmp({ DORI_HOME: "/srv/dori" }, home)).toBe("state/test-tmp");
  });

  test("a relative DORI_TEST_TMP is forwarded as it stands and an absolute one is not", () => {
    expect(remoteTestTmp(env({ DORI_TEST_TMP: "scratch/t" }), home)).toBe("scratch/t");
    expect(remoteTestTmp(env({ DORI_TEST_TMP: join(home, "scratch", "t") }), home)).toBeUndefined();
  });

  test("an absolute DORI_TEST_TMP names nothing portable", () => {
    expect(remoteTestTmp(env({ DORI_TEST_TMP: join(home, ".dori", "scratch") }), home)).toBeUndefined();
  });
});

describe("pruning the managed root", () => {
  test("an old run goes, a fresh one stays, and --dry-run removes nothing", () => {
    const root = tempDir("dori-prune-");
    const old = aged(root, "bun-old", 25);
    const fresh = aged(root, "bun-fresh", 1);
    const dry = pruneDir({ dir: root, dryRun: true });
    expect([...dry.removed]).toEqual(["bun-old"]);
    expect(existsSync(old)).toBe(true);
    const real = pruneDir({ dir: root });
    expect([...real.removed]).toEqual(["bun-old"]);
    expect(real.kept).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test("a root no run has created yet holds nothing to remove", () => {
    expect(pruneDir({ dir: join(tempDir("dori-absent-"), "never") })).toEqual({ removed: [], kept: 0 });
  });

  test("the CLI prunes the root DORI_TEST_TMP names and says what it kept", () => {
    const root = tempDir("dori-cli-prune-");
    const old = aged(root, "bun-old", 25);
    const fresh = aged(root, "bun-fresh", 1);
    const os = tempDir("dori-cli-os-");
    const legacy = aged(os, ".abc.bun-chrome", 25);
    const lines = withRoot(root, () => captured(() => runTestTmp(parse(["test-tmp", "prune", "--dir", os]), "prune")));
    expect(lines).toContain(`TEST_TMP_pruned=1 kept=1 root=${root}`);
    expect(lines).toContain(`OS_TEMP_pruned=1 kept=0 dir=${os}`);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test("the CLI refuses a sub-24h window on a shared root or the real OS temp dir", () => {
    expect(() => withoutRoot(() => runTestTmp(parse(["test-tmp", "prune", "--older-than", "0"]), "prune"))).toThrow(
      /refusing/,
    );
    expect(() => withoutRoot(() => runTestTmp(parse(["test-tmp", "prune", "--older-than", "1"]), "prune"))).toThrow(
      /refusing/,
    );
    const root = tempDir("dori-cli-scratch-");
    expect(() => withRoot(root, () => runTestTmp(parse(["test-tmp", "prune", "--older-than", "0"]), "prune"))).toThrow(
      /refusing/,
    );
    const os = tempDir("dori-cli-os-");
    expect(
      withRoot(root, () => runTestTmp(parse(["test-tmp", "prune", "--older-than", "0", "--dir", os]), "prune")),
    ).toBe(0);
    expect(DEFAULT_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });

  test("an unknown subcommand is refused", () => {
    expect(() => runTestTmp(parse(["test-tmp", "list"]), "list")).toThrow(/unknown test-tmp command/);
  });
});

describe("the sweep's names and windows", () => {
  test("--older-than takes a span or a bare number of hours", () => {
    expect(parseAge("1d")).toBe(24 * 60 * 60 * 1000);
    expect(parseAge("12h")).toBe(12 * 60 * 60 * 1000);
    expect(parseAge("30m")).toBe(30 * 60 * 1000);
    expect(parseAge("45s")).toBe(45 * 1000);
    expect(parseAge("2")).toBe(2 * 60 * 60 * 1000);
    expect(() => parseAge("yesterday")).toThrow(/--older-than/);
  });

  test("only this suite's dori-*, omo-stats-* and bun-chrome entries are claimed", () => {
    expect(osTempName("dori-run-abc")).toBe(true);
    expect(osTempName("omo-stats-abc")).toBe(true);
    expect(osTempName(".bf6322ad71453a23-00000000.bun-chrome")).toBe(true);
    expect(osTempName("not-ours-abc")).toBe(false);
  });
});

describe("a child's run directory leaves with the child", () => {
  test("the probe's run directory is under the root and gone once the probe exits", async () => {
    const log = join(tempDir("dori-probe-run-"), "probe.log");
    writeFileSync(log, "");
    const proc = Bun.spawn([process.execPath, "test", join(import.meta.dir, "fixtures/temp-cleanup-probe.ts")], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, TEMP_PROBE_MODE: "clean", TEMP_PROBE_LOG: log },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [code] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code).toBe(0);
    const runDir = readFileSync(`${log}.run`, "utf8").trim();
    expect(runDir.startsWith(testTmpRoot())).toBe(true);
    expect(basename(runDir)).toMatch(/^bun-[0-9a-z]+(-\d+)?$/);
    expect(existsSync(runDir)).toBe(false);
  });
});
