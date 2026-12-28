import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tempDir } from "./temp-registry.ts";

const repoRoot = resolve(import.meta.dir, "..");
const hook = ".githooks/pre-commit";
const slowTest = (name: string, fn: () => void): void => {
  test(name, fn, 20_000);
};
const tabbed = (name: string) => `export function ${name}(): number {\n\treturn 1;\n}\n`;
const clean = (name: string) => `export function ${name}(): number {\n  return 1;\n}\n`;

function result(r: ReturnType<typeof Bun.spawnSync>) {
  return { code: r.exitCode, out: r.stdout?.toString() ?? "", err: r.stderr?.toString() ?? "" };
}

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
  const spawnGit = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, env: gitEnv, windowsHide: true });
  const git = (...args: string[]) => {
    const r = spawnGit(args);
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  copyFileSync(join(repoRoot, ".oxlintrc.json"), join(root, ".oxlintrc.json"));
  copyFileSync(join(repoRoot, "bunfig.toml"), join(root, "bunfig.toml"));
  copyFileSync(join(repoRoot, ".gitignore"), join(root, ".gitignore"));
  mkdirSync(join(root, "scripts/oxlint"), { recursive: true });
  copyFileSync(join(repoRoot, "scripts/oxlint/imports.ts"), join(root, "scripts/oxlint/imports.ts"));
  mkdirSync(join(root, ".githooks"), { recursive: true });
  copyFileSync(join(repoRoot, hook), join(root, hook));
  chmodSync(join(root, hook), 0o755);
  writeFileSync(join(root, "README.md"), "base\n");
  git("add", "README.md", ".oxlintrc.json", "bunfig.toml", "scripts/oxlint/imports.ts", ".gitignore");
  git("commit", "-qm", "base");
  const stage = (name: string, content: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
    git("add", "--", name);
  };
  const runHook = () => result(Bun.spawnSync(["bash", hook], { cwd: root, env: gitEnv, windowsHide: true }));
  const commit = (message: string) => result(spawnGit(["commit", "-m", message]));
  const enableHook = () => git("config", "core.hooksPath", ".githooks");
  return { root, git, stage, runHook, commit, enableHook };
}

describe("pre-commit hook", () => {
  slowTest("blocks a staged .ts file with a tab-indented line and names the fix command", () => {
    const { stage, runHook } = setup();
    stage("tab.ts", tabbed("tab"));
    const r = runHook();
    expect(r.code).toBe(1);
    expect(r.err).toContain("tab.ts has tab-indented staged lines");
    expect(r.err).toContain("bun run fmt, then git add");
  });

  slowTest("passes a staged two-space .ts file", () => {
    const { stage, runHook } = setup();
    stage("ok.ts", clean("ok"));
    const r = runHook();
    expect(r.code).toBe(0);
    expect(r.err).toContain("1 file is formatted.");
  });

  slowTest("blocks a nested .tsx file with a tab-indented line", () => {
    const { stage, runHook } = setup();
    stage("src/nested/widget.tsx", "export function Widget(): unknown {\n\treturn <div>hi</div>;\n}\n");
    const r = runHook();
    expect(r.code).toBe(1);
    expect(r.err).toContain("src/nested/widget.tsx has tab-indented staged lines");
    expect(r.err).toContain("bun run fmt, then git add");
  });

  slowTest("passes a nested two-space .tsx file", () => {
    const { stage, runHook } = setup();
    stage("src/nested/widget.tsx", "export function Widget(): unknown {\n  return <div>hi</div>;\n}\n");
    const r = runHook();
    expect(r.code).toBe(0);
    expect(r.err).toContain("1 file is formatted.");
  });

  slowTest("blocks a staged .ts file that fails Bun lint and names the fix command", () => {
    const { stage, runHook } = setup();
    stage("lint.ts", "export function lint(): number {\n  const unused = 1;\n  return 2;\n}\n");
    const r = runHook();
    expect(r.code).toBe(1);
    expect(r.err).toContain("bun lint failed on the staged");
    expect(r.err).toContain("bun run lint");
  });

  slowTest("ignores staged fixture and pair-socket tab-indented files, and checks a mixed included file", () => {
    const { stage, runHook } = setup();
    stage("test/fixtures/fixture.ts", tabbed("fixture"));
    stage("tools/pair-socket/src/app.ts", "export const x = 1;\n\tconst y = 2;\n");
    const ignoredOnly = runHook();
    expect(ignoredOnly.code).toBe(0);
    expect(ignoredOnly.err).not.toContain("pre-commit:");
    stage("src/ok.ts", clean("ok"));
    const mixed = runHook();
    expect(mixed.code).toBe(0);
    expect(mixed.err).toContain("1 file is formatted.");
  });

  slowTest("blocks when the staged blob has tab indentation and the working tree is clean", () => {
    const { root, stage, runHook } = setup();
    stage("staged-bad.ts", tabbed("bad"));
    writeFileSync(join(root, "staged-bad.ts"), clean("bad"));
    const r = runHook();
    expect(r.code).toBe(1);
    expect(r.err).toContain("staged-bad.ts has tab-indented staged lines");
  });

  slowTest("passes when the working tree has tab indentation or is deleted but the staged blob is clean", () => {
    const { root, stage, runHook } = setup();
    stage("staged-clean.ts", clean("clean"));
    writeFileSync(join(root, "staged-clean.ts"), tabbed("clean"));
    expect(runHook().code).toBe(0);
    rmSync(join(root, "staged-clean.ts"));
    expect(runHook().code).toBe(0);
  });

  slowTest("runs through core.hooksPath on git commit", () => {
    const blockedSetup = setup();
    blockedSetup.enableHook();
    blockedSetup.stage("tab.ts", tabbed("tab"));
    const blocked = blockedSetup.commit("tab commit");
    expect(blocked.code).not.toBe(0);
    expect(blocked.err).toContain("tab.ts has tab-indented staged lines");
    expect(blocked.err).toContain("bun run fmt, then git add");
    const passedSetup = setup();
    passedSetup.enableHook();
    passedSetup.stage("ok.ts", clean("ok"));
    const passed = passedSetup.commit("good commit");
    expect(passed.code).toBe(0);
    expect(passed.err).toContain("1 file is formatted.");
  });
});
