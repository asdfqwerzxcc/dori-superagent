import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

describe("omo workspace config", () => {
  test("creates the project config with formatOnMutation off and stays idempotent", () => {
    const root = tempDir("omo-workspace-");
    expect(omoProjectConfigPath(root)).toBe(join(root, ".omo", "omo.json"));
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(configOf(root)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("merges into an existing JSON config, keeping other keys and formatOnMutation options", () => {
    const root = tempDir("omo-workspace-");
    const path = join(root, ".omo", "omo.json");
    mkdirSync(join(root, ".omo"), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        categories: { quick: { model: "fast" } },
        formatOnMutation: { mode: "best-effort", languages: { python: false }, timeoutMs: 5000 },
      }),
    );
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(configOf(root)).toEqual({
      categories: { quick: { model: "fast" } },
      formatOnMutation: { mode: "off", languages: { python: false }, timeoutMs: 5000 },
    });
  });

  test("reads and updates a BOM jsonc with comments and trailing commas, preserving them", () => {
    const root = tempDir("omo-jsonc-");
    mkdirSync(join(root, ".omo"), { recursive: true });
    const jsonc = join(root, ".omo", "omo.jsonc");
    const source =
      '\uFEFF// OMO configuration\r\n{\r\n  // keep me\r\n  "categories": { "quick": { "model": "fast", }, },\r\n' +
      '  "formatOnMutation": {\r\n    "mode": "best-effort", // tune\r\n    "languages": { "python": false, },\r\n  },\r\n}\r\n';
    writeFileSync(jsonc, source);
    expect(ensureNoMutationFormat(root)).toBe(true);
    const text = readFileSync(jsonc, "utf8");
    expect(text.startsWith("\uFEFF// OMO configuration\r\n")).toBe(true);
    expect(text).toContain("// keep me");
    expect(text).toContain("// tune");
    expect(text).toContain('"mode": "off"');
    expect(text).not.toContain("best-effort");
    expect(text).toContain('"python": false');
    expect(text).toContain('"quick": { "model": "fast", }');
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("inserts formatOnMutation into a commented jsonc without one", () => {
    const root = tempDir("omo-jsonc-");
    mkdirSync(join(root, ".omo"), { recursive: true });
    const jsonc = join(root, ".omo", "omo.jsonc");
    writeFileSync(jsonc, '{\n  // header\n  "categories": { "quick": { "model": "fast" }, },\n}\n');
    expect(ensureNoMutationFormat(root)).toBe(true);
    const text = readFileSync(jsonc, "utf8");
    expect(text).toContain("// header");
    expect(text).toContain('"formatOnMutation": { "mode": "off" }');
    expect(text).toContain('"categories": { "quick": { "model": "fast" }, }');
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("refuses an unparsable config with its path", () => {
    const broken = tempDir("omo-workspace-");
    mkdirSync(join(broken, ".omo"), { recursive: true });
    writeFileSync(join(broken, ".omo", "omo.jsonc"), "{ not json");
    expect(() => ensureNoMutationFormat(broken)).toThrow(Refusal);
    expect(() => ensureNoMutationFormat(broken)).toThrow(join(broken, ".omo", "omo.jsonc"));
  });

  test("ignores a symlinked .omo directory and never follows or replaces symlinked config files", () => {
    const root = tempDir("omo-symlink-");
    const target = tempDir("omo-target-");
    writeFileSync(join(target, "keep.txt"), "keep");
    const dirLink = join(root, ".omo");
    symlinkSync(target, dirLink, process.platform === "win32" ? "junction" : "dir");
    expect(omoProjectConfigPath(root)).toBeUndefined();
    expect(ensureNoMutationFormat(root)).toBe(false);
    expect(existsSync(join(target, "omo.json"))).toBe(false);
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
    unlinkSync(dirLink);

    mkdirSync(join(root, ".omo"), { recursive: true });
    const configLink = join(root, ".omo", "omo.json");
    symlinkSync(target, configLink, process.platform === "win32" ? "junction" : "dir");
    expect(omoProjectConfigPath(root)).toBe(join(root, ".omo", "omo.jsonc"));
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(lstatSync(configLink).isSymbolicLink()).toBe(true);
    expect(configOf(root, "omo.jsonc")).toEqual({ formatOnMutation: { mode: "off" } });
    expect(existsSync(join(target, "omo.json"))).toBe(false);
  });

  test("covers a custom worktrees root outside dori home with its own config", () => {
    const home = tempDir("omo-home-");
    const worktrees = tempDir("omo-trees-");
    ensureDoriOmoConfig(home, worktrees);
    expect(configOf(home)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(configOf(worktrees)).toEqual({ formatOnMutation: { mode: "off" } });
  });

  test("dori up gives a cwd outside DORI_HOME a mode-off config omo reads", async () => {
    const w = new World();
    const d = w.deps();
    const project = tempDir("dori-project-");
    await captureIo(async () => {
      await up(d, project);
      return 0;
    });
    expect(configOf(project)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(configOf(d.store.root)).toEqual({ formatOnMutation: { mode: "off" } });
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

  test("a non-worktree local lane configures its project cwd outside DORI_HOME", async () => {
    const { d, brief } = setup();
    const project = tempDir("dori-plain-lane-");
    await withEnv({ DORI_WORKTREES_DIR: undefined }, async () => {
      await startLane(d, "plain", brief, { group: "w1", cwd: project });
    });
    expect(configOf(project)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(existsSync(join(d.store.root, "worktrees"))).toBe(false);
  });
});
