import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { contains, gitSafeToWrite, protectedRoot } from "../src/omo-guards.ts";
import { ensureDoriOmoConfig, ensureNoMutationFormat } from "../src/omo-workspace.ts";
import { Refusal } from "../src/refusal.ts";
import { withEnv } from "./lanes-setup.ts";
import { tempDir } from "./temp-registry.ts";

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} -> ${r.status}: ${r.stderr}`);
  return r.stdout;
};

const initRepo = (dir: string, files: Record<string, string>): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Dori Test");
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "base");
};

describe("omo guards", () => {
  test("contains keeps children whose names start with .. inside their parent", () => {
    expect(contains("C:/x", "C:/x/..foo")).toBe(true);
    expect(contains("C:/x", "C:/x/sub/file")).toBe(true);
    expect(contains("C:/x", "C:/x/..")).toBe(false);
    expect(contains("C:/x", "C:/xy/file")).toBe(false);
    expect(protectedRoot(join(homedir(), ".omo", "..foo"))).toBe(true);
  });

  test("git safety fails closed when git cannot answer and leaves tracked configs untouched", async () => {
    const repo = tempDir("omo-guards-");
    const text = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    initRepo(repo, { ".omo/omo.jsonc": text, "keep.txt": "keep" });
    const path = join(repo, ".omo", "omo.jsonc");
    await withEnv({ PATH: "" }, async () => {
      expect(gitSafeToWrite(repo, path)).toBe(false);
      expect(ensureNoMutationFormat(repo)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(text);
    });
  });

  test("a subdirectory cwd sees and refuses a tracked overriding config at the repo root", () => {
    const repo = tempDir("omo-guards-");
    const app = join(repo, "packages", "app");
    const text = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    initRepo(repo, { ".omo/omo.jsonc": text, "packages/app/keep.txt": "keep" });
    const home = tempDir("omo-guards-home-");
    expect(() => ensureDoriOmoConfig(home, undefined, app)).toThrow(Refusal);
    expect(() => ensureDoriOmoConfig(home, undefined, app)).toThrow(join(repo, ".omo", "omo.jsonc"));
    expect(readFileSync(join(repo, ".omo", "omo.jsonc"), "utf8")).toBe(text);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  test("refuses tracked formatOnMutation objects without a mode key", () => {
    const home = tempDir("omo-guards-home-");
    for (const text of ['{"formatOnMutation":{"languages":{"python":false}}}\n', '{"formatOnMutation":{}}\n']) {
      const repo = tempDir("omo-guards-");
      initRepo(repo, { ".omo/omo.jsonc": text });
      expect(() => ensureDoriOmoConfig(home, undefined, repo)).toThrow(Refusal);
      expect(readFileSync(join(repo, ".omo", "omo.jsonc"), "utf8")).toBe(text);
      expect(git(repo, "status", "--porcelain")).toBe("");
    }
  });

  test("surfaces a malformed tracked config as a Refusal naming the file", () => {
    const repo = tempDir("omo-guards-");
    const text = "{ not json\n";
    initRepo(repo, { ".omo/omo.jsonc": text });
    const home = tempDir("omo-guards-home-");
    expect(ensureNoMutationFormat(repo)).toBe(false);
    expect(() => ensureDoriOmoConfig(home, undefined, repo)).toThrow(Refusal);
    expect(() => ensureDoriOmoConfig(home, undefined, repo)).toThrow(join(repo, ".omo", "omo.jsonc"));
    expect(readFileSync(join(repo, ".omo", "omo.jsonc"), "utf8")).toBe(text);
  });
});
