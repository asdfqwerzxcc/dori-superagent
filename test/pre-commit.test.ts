import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./temp-registry.ts";

const repoRoot = resolve(import.meta.dir, "..");
const hook = ".githooks/pre-commit";

function setup() {
  const root = tempDir("dori-pre-commit-");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, "empty-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, "");
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: root, env: gitEnv, windowsHide: true });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  copyFileSync(join(repoRoot, "biome.jsonc"), join(root, "biome.jsonc"));
  copyFileSync(join(repoRoot, ".gitignore"), join(root, ".gitignore"));
  symlinkSync(
    join(repoRoot, "node_modules"),
    join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  mkdirSync(join(root, ".githooks"), { recursive: true });
  copyFileSync(join(repoRoot, hook), join(root, hook));
  writeFileSync(join(root, "README.md"), "base\n");
  git("add", "README.md");
  git("commit", "-qm", "base");
  const stage = (name: string, content: string) => {
    writeFileSync(join(root, name), content);
    git("add", "--", name);
  };
  const run = () => {
    const r = Bun.spawnSync(["bash", hook], { cwd: root, env: gitEnv, windowsHide: true });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  return { stage, run };
}

describe("pre-commit hook", () => {
  test("blocks a staged .ts file with a tab-indented line and names the fix command", () => {
    const { stage, run } = setup();
    stage("tab.ts", "export function tab(): number {\n\treturn 1;\n}\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain("tab.ts has tab-indented staged lines");
    expect(r.err).toContain("bunx biome format --write");
  });

  test("passes a staged two-space .ts file", () => {
    const { stage, run } = setup();
    stage("ok.ts", "export function ok(): number {\n  return 2;\n}\n");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.err).toContain("Checked 1 file");
  });

  test("blocks a staged .ts file that fails biome check and names the fix command", () => {
    const { stage, run } = setup();
    stage("lint.ts", "export function lint(): number {\n  const unused = 1;\n  return 2;\n}\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain("biome check failed on the staged");
    expect(r.err).toContain("bunx biome check --write");
  });
});
