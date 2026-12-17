import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { omoProjectConfigDirs } from "../src/omo-effective.ts";
import { homeBoundaries } from "../src/omo-guards.ts";
import { ensureDoriOmoConfig } from "../src/omo-workspace.ts";
import { Refusal } from "../src/refusal.ts";
import { withEnv } from "./lanes-setup.ts";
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

describe("omo harness boundaries", () => {
  test("leaves an ordinary project checkout outside harness roots untouched", async () => {
    const root = tempDir("omo-outside-");
    const home = join(root, "user");
    const repo = join(root, "other", "repo");
    mkdirSync(join(home, ".omo"), { recursive: true });
    writeFileSync(join(home, ".omo", "omo.json"), '{"formatOnMutation":{"mode":"off"}}\n');
    initRepo(repo, { "keep.txt": "keep" });
    const ancestor = join(root, ".omo", "omo.jsonc");
    mkdirSync(dirname(ancestor), { recursive: true });
    const enabled = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    writeFileSync(ancestor, enabled);
    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      const doriHome = join(root, "dori");
      mkdirSync(doriHome, { recursive: true });
      expect(() => ensureDoriOmoConfig(doriHome, undefined, repo)).not.toThrow();
      expect(readFileSync(ancestor, "utf8")).toBe(enabled);
      expect(existsSync(join(repo, ".omo"))).toBe(false);
      expect(configOf(doriHome)).toEqual({ formatOnMutation: { mode: "off" } });
      expect(git(repo, "status", "--porcelain")).toBe("");
    });
  });

  test("excludes both env-home and os.homedir boundaries from project config layers", async () => {
    const envH = tempDir("omo-env-");
    const osH = tempDir("omo-os-");
    const proj = join(osH, "proj");
    mkdirSync(proj, { recursive: true });
    const boundaries = homeBoundaries({ HOME: envH, USERPROFILE: osH }, osH);
    expect(boundaries).toHaveLength(2);
    expect(omoProjectConfigDirs(proj, boundaries)).toEqual([proj]);
    await withEnv({ HOME: envH, USERPROFILE: osH }, async () => {
      if (homedir() !== osH) return;
      mkdirSync(join(envH, ".omo"), { recursive: true });
      writeFileSync(join(envH, ".omo", "omo.json"), '{"formatOnMutation":{"mode":"best-effort"}}\n');
      mkdirSync(join(osH, ".omo"), { recursive: true });
      writeFileSync(join(osH, ".omo", "omo.json"), '{"formatOnMutation":{"mode":"off"}}\n');
      const repo = join(osH, "repo");
      initRepo(repo, { "keep.txt": "keep" });
      expect(() => ensureDoriOmoConfig(tempDir("omo-dori-"), osH, repo)).toThrow(Refusal);
    });
  });
});
