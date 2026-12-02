import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RANGE, jsonOf, render, runTests, selectFromDiff } from "../src/cli-tests.ts";
import { parse, USAGE } from "../src/cli-args.ts";
import type { Deps } from "../src/harness.ts";
import { spawnExec } from "../src/runtime/exec.ts";

const dir = mkdtempSync(join(tmpdir(), "dori-tests-cli-"));
const deps = { exec: spawnExec } as unknown as Deps;

const git = async (...args: string[]): Promise<string> => {
  const r = await spawnExec("git", ["-C", dir, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
};

const write = (file: string, text: string): void => {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
};

beforeAll(async () => {
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "tests@test.local");
  await git("config", "user.name", "tests test");
  write("src/convention.ts", "export const x = 1;\n");
  write("test/convention.test.ts", 'import { x } from "../src/convention.ts";\n');
  write("docs/guide.md", "base\n");
  await git("add", ".");
  await git("commit", "-qm", "base");
  write("src/convention.ts", "export const x = 2;\n");
  await git("add", ".");
  await git("commit", "-qm", "source change");
  write("docs/guide.md", "changed\n");
  await git("add", ".");
  await git("commit", "-qm", "docs only");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const captured = async (run: () => Promise<number>): Promise<{ code: number; lines: string[] }> => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => {
    lines.push(a.join(" "));
  };
  try {
    return { code: await run(), lines };
  } finally {
    console.log = log;
  }
};

describe("selecting from a real git diff", () => {
  test("a source change selects its convention test and prints the bun line", async () => {
    const selection = await selectFromDiff(deps, dir, "HEAD~2..HEAD~1");
    expect(selection.result.changed).toEqual(["src/convention.ts"]);
    expect(selection.result.selected).toEqual([
      { file: "test/convention.test.ts", via: "convention", from: "src/convention.ts" },
    ]);
    const lines = render(selection);
    expect(lines[0]).toBe("TESTS 1 of 1 for HEAD~2..HEAD~1");
    expect(lines.at(-1)).toBe("bun test test/convention.test.ts");
  });

  test("a docs-only diff says so and suggests the full suite", async () => {
    const selection = await selectFromDiff(deps, dir, "HEAD~1..HEAD");
    expect(selection.result.changed).toEqual([]);
    const lines = render(selection);
    expect(lines).toEqual([
      "TESTS 0 of 1 for HEAD~1..HEAD",
      "NO SOURCE CHANGES: docs, tests and configs select nothing",
      "full suite: bun test",
    ]);
  });

  test("--json carries the selection, the counts and the command", async () => {
    const selection = await selectFromDiff(deps, dir, "HEAD~2..HEAD~1");
    expect(JSON.parse(jsonOf(selection))).toEqual({
      range: "HEAD~2..HEAD~1",
      testFiles: 1,
      changed: ["src/convention.ts"],
      selected: [{ file: "test/convention.test.ts", via: "convention", from: "src/convention.ts" }],
      unmatched: [],
      closest: [],
      command: "bun test test/convention.test.ts",
    });
  });

  test("a range git cannot read is refused with git's own reason", async () => {
    await expect(selectFromDiff(deps, dir, "no-such-ref..HEAD")).rejects.toThrow("git diff no-such-ref..HEAD failed");
  });
});

describe("the tests command", () => {
  const calls: string[][] = [];
  const fake = {
    exec: async (cmd: string, argv: readonly string[]) => {
      calls.push([cmd, ...argv]);
      if (argv.includes("--show-toplevel")) return { code: 0, stdout: `${dir}\n`, stderr: "" };
      return { code: 0, stdout: "src/convention.ts\n", stderr: "" };
    },
  } as unknown as Deps;

  test("--diff is passed to git diff, and --json prints one object", async () => {
    calls.length = 0;
    const { code, lines } = await captured(() =>
      runTests(fake, parse(["tests", "--diff", "HEAD~2..HEAD~1", "--json"])),
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      ["git", "-C", process.cwd(), "rev-parse", "--show-toplevel"],
      ["git", "-C", dir, "diff", "--name-only", "HEAD~2..HEAD~1"],
    ]);
    expect(JSON.parse(lines.join("\n")).command).toBe("bun test test/convention.test.ts");
  });

  test("the default range is origin/main...HEAD and the text output ends with the command", async () => {
    calls.length = 0;
    const { code, lines } = await captured(() => runTests(fake, parse(["tests"])));
    expect(code).toBe(0);
    expect(calls[1]).toEqual(["git", "-C", dir, "diff", "--name-only", DEFAULT_RANGE]);
    expect(lines.at(-1)).toBe("bun test test/convention.test.ts");
  });

  test("an extra argument is refused before any git call", async () => {
    calls.length = 0;
    await expect(runTests(fake, parse(["tests", "extra"]))).rejects.toThrow("tests takes no arguments");
    expect(calls).toEqual([]);
  });

  test("--diff without a value is refused by the parser, not read as a range", () => {
    expect(() => parse(["tests", "--diff"])).toThrow("--diff needs a value");
  });

  test("the usage lists the command", () => {
    expect(USAGE).toContain("dori tests [--diff <range>] [--json]");
  });
});
