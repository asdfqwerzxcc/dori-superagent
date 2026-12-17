import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { up } from "../src/cli-up.ts";
import { startLane } from "../src/lanes.ts";
import { ensureDoriOmoConfig, ensureNoMutationFormat, omoProjectConfigPath } from "../src/omo-workspace.ts";
import { Refusal } from "../src/refusal.ts";
import { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";
import { repoWorld, withEnv } from "./lanes-setup.ts";
import { tempDir } from "./temp-registry.ts";

const configOf = (root: string, name = "omo.json"): Record<string, unknown> =>
  JSON.parse(readFileSync(join(root, ".omo", name), "utf8")) as Record<string, unknown>;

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

const linkDir = (target: string, path: string) =>
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");

describe("omo workspace config guards", () => {
  test("ignores symlinked .omo directories, config files, and a non-directory .omo", () => {
    const root = tempDir("omo-symlink-");
    const target = tempDir("omo-target-");
    writeFileSync(join(target, "keep.txt"), "keep");
    const dirLink = join(root, ".omo");
    linkDir(target, dirLink);
    expect(omoProjectConfigPath(root)).toBeUndefined();
    expect(ensureNoMutationFormat(root)).toBe(false);
    expect(existsSync(join(target, "omo.json"))).toBe(false);
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
    unlinkSync(dirLink);

    mkdirSync(join(root, ".omo"), { recursive: true });
    const configLink = join(root, ".omo", "omo.json");
    linkDir(target, configLink);
    expect(omoProjectConfigPath(root)).toBe(join(root, ".omo", "omo.jsonc"));
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(lstatSync(configLink).isSymbolicLink()).toBe(true);
    expect(configOf(root, "omo.jsonc")).toEqual({ formatOnMutation: { mode: "off" } });
    expect(existsSync(join(target, "omo.json"))).toBe(false);

    const both = tempDir("omo-symlink-");
    mkdirSync(join(both, ".omo"), { recursive: true });
    linkDir(target, join(both, ".omo", "omo.json"));
    linkDir(target, join(both, ".omo", "omo.jsonc"));
    expect(omoProjectConfigPath(both)).toBeUndefined();
    expect(ensureNoMutationFormat(both)).toBe(false);
    expect(lstatSync(join(both, ".omo", "omo.json")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(both, ".omo", "omo.jsonc")).isSymbolicLink()).toBe(true);

    const file = tempDir("omo-file-");
    writeFileSync(join(file, ".omo"), "not a directory");
    expect(omoProjectConfigPath(file)).toBeUndefined();
    expect(ensureNoMutationFormat(file)).toBe(false);
  });

  test("covers a custom worktrees root outside dori home with its own config", () => {
    const home = tempDir("omo-home-");
    const worktrees = tempDir("omo-trees-");
    ensureDoriOmoConfig(home, worktrees);
    expect(configOf(home)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(configOf(worktrees)).toEqual({ formatOnMutation: { mode: "off" } });
  });

  test("never touches home, an ancestor of home, or omo's global config directory", () => {
    const home = homedir();
    const globalFiles = [join(home, ".omo", "omo.jsonc"), join(home, ".omo", "omo.json")];
    const before = globalFiles.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : null));
    const ancestor = dirname(home);
    const ancestorBefore = existsSync(join(ancestor, ".omo"));
    expect(ensureNoMutationFormat(home)).toBe(false);
    expect(ensureNoMutationFormat(ancestor)).toBe(false);
    expect(ensureNoMutationFormat(join(home, ".omo"))).toBe(false);
    const doriHome = tempDir("omo-home-");
    ensureDoriOmoConfig(doriHome, undefined, home);
    expect(globalFiles.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : null))).toEqual(before);
    expect(existsSync(join(ancestor, ".omo"))).toBe(ancestorBefore);
    expect(existsSync(join(home, ".omo", ".omo"))).toBe(false);
  });

  test("never rewrites a tracked project config and refuses an overriding one", () => {
    const home = tempDir("omo-home-");
    const repo = join(home, "repo");
    const text = '{"formatOnMutation":{"mode":"best-effort"},"other":true}\n';
    initRepo(repo, { ".omo/omo.jsonc": text, "keep.txt": "keep" });
    const path = join(repo, ".omo", "omo.jsonc");
    expect(ensureNoMutationFormat(repo)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(() => ensureDoriOmoConfig(home, undefined, repo)).toThrow(Refusal);
    expect(() => ensureDoriOmoConfig(home, undefined, repo)).toThrow(path);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  test("creates no unignored file in a git checkout, but writes where .omo is ignored", () => {
    const unignored = tempDir("omo-git-");
    initRepo(unignored, { "keep.txt": "keep" });
    expect(ensureNoMutationFormat(unignored)).toBe(false);
    expect(existsSync(join(unignored, ".omo"))).toBe(false);
    expect(git(unignored, "status", "--porcelain")).toBe("");

    const ignored = tempDir("omo-git-");
    initRepo(ignored, { ".gitignore": ".omo/\n", "keep.txt": "keep" });
    expect(ensureNoMutationFormat(ignored)).toBe(true);
    expect(configOf(ignored)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(git(ignored, "status", "--porcelain")).toBe("");
  });

  test("detects a tracked nearer config in a lane worktree and updates an ignored one", () => {
    const home = tempDir("omo-home-");
    const trees = tempDir("omo-trees-");
    const trackedTree = join(trees, "tracked");
    const override = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    initRepo(trackedTree, { ".omo/omo.jsonc": override, "keep.txt": "keep" });
    expect(() => ensureDoriOmoConfig(home, trees, trackedTree)).toThrow(Refusal);
    expect(() => ensureDoriOmoConfig(home, trees, trackedTree)).toThrow(join(trackedTree, ".omo", "omo.jsonc"));
    expect(readFileSync(join(trackedTree, ".omo", "omo.jsonc"), "utf8")).toBe(override);
    expect(git(trackedTree, "status", "--porcelain")).toBe("");

    const ignoredTree = join(trees, "ignored");
    initRepo(ignoredTree, { ".gitignore": ".omo/\n", "keep.txt": "keep" });
    const ignoredConfig = join(ignoredTree, ".omo", "omo.jsonc");
    mkdirSync(join(ignoredTree, ".omo"), { recursive: true });
    writeFileSync(ignoredConfig, override);
    ensureDoriOmoConfig(home, trees, ignoredTree);
    expect(readFileSync(ignoredConfig, "utf8")).toContain('"mode":"off"');
    expect(git(ignoredTree, "status", "--porcelain")).toBe("");
  });

  test("dori up leaves an ordinary project checkout untouched and writes only DORI_HOME", async () => {
    const w = new World();
    const d = w.deps();
    const project = tempDir("dori-project-");
    const projectConfig = join(project, ".omo", "omo.json");
    mkdirSync(dirname(projectConfig), { recursive: true });
    const enabled = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    writeFileSync(projectConfig, enabled);
    await captureIo(async () => {
      await up(d, project);
      return 0;
    });
    expect(configOf(d.store.root)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(readFileSync(projectConfig, "utf8")).toBe(enabled);
  });

  test("dori up does not add a project config inside DORI_HOME", async () => {
    const w = new World();
    const d = w.deps();
    const project = join(d.store.root, "project");
    mkdirSync(project, { recursive: true });
    await captureIo(async () => {
      await up(d, project);
      return 0;
    });
    expect(existsSync(join(project, ".omo"))).toBe(false);
    expect(configOf(d.store.root)).toEqual({ formatOnMutation: { mode: "off" } });
  });

  test("a local lane start writes the harness config before opening the session", async () => {
    const { d, brief } = repoWorld();
    await withEnv({ DORI_WORKTREES_DIR: undefined }, async () => {
      await startLane(d, "own-tree", brief, { group: "w1" });
    });
    expect(configOf(d.store.root)).toEqual({ formatOnMutation: { mode: "off" } });
  });

  test("a lane with a custom worktrees root configures that root too", async () => {
    const { d, brief } = repoWorld();
    const trees = tempDir("dori-trees-");
    await withEnv({ DORI_WORKTREES_DIR: trees }, async () => {
      await startLane(d, "outside-tree", brief, { group: "w1" });
    });
    expect(configOf(d.store.root)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(configOf(trees)).toEqual({ formatOnMutation: { mode: "off" } });
  });

  test("a non-worktree local lane leaves its project cwd outside DORI_HOME alone", async () => {
    const { d, brief } = setup();
    const project = tempDir("dori-plain-lane-");
    const projectConfig = join(project, ".omo", "omo.json");
    mkdirSync(dirname(projectConfig), { recursive: true });
    const enabled = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    writeFileSync(projectConfig, enabled);
    await withEnv({ DORI_WORKTREES_DIR: undefined }, async () => {
      await startLane(d, "plain", brief, { group: "w1", cwd: project });
    });
    expect(readFileSync(projectConfig, "utf8")).toBe(enabled);
    expect(configOf(d.store.root)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(existsSync(join(d.store.root, "worktrees"))).toBe(false);
  });
});
