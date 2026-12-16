import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startLane } from "../src/lanes.ts";
import { ensureDoriOmoConfig, ensureNoMutationFormat, omoProjectConfigPath } from "../src/omo-workspace.ts";
import { Refusal } from "../src/refusal.ts";
import { repoWorld } from "./lanes-setup.ts";
import { tempDir } from "./temp-registry.ts";

const configOf = (root: string): Record<string, unknown> =>
  JSON.parse(readFileSync(omoProjectConfigPath(root), "utf8")) as Record<string, unknown>;

describe("omo workspace config", () => {
  test("creates the project config with formatOnMutation off and stays idempotent", () => {
    const root = tempDir("omo-workspace-");
    expect(existsSync(omoProjectConfigPath(root))).toBe(false);
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(configOf(root)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("merges into an existing config, keeping other keys and formatOnMutation options", () => {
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

  test("updates an existing omo.jsonc in place and refuses an unparsable config with its path", () => {
    const root = tempDir("omo-workspace-");
    mkdirSync(join(root, ".omo"), { recursive: true });
    const jsonc = join(root, ".omo", "omo.jsonc");
    writeFileSync(jsonc, JSON.stringify({ formatOnMutation: { mode: "best-effort" } }));
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(existsSync(join(root, ".omo", "omo.json"))).toBe(false);
    expect(configOf(root)).toEqual({ formatOnMutation: { mode: "off" } });

    const broken = tempDir("omo-workspace-");
    mkdirSync(join(broken, ".omo"), { recursive: true });
    writeFileSync(join(broken, ".omo", "omo.jsonc"), "{ not json");
    expect(() => ensureNoMutationFormat(broken)).toThrow(Refusal);
    expect(() => ensureNoMutationFormat(broken)).toThrow(join(broken, ".omo", "omo.jsonc"));
  });

  test("covers a custom worktrees root outside dori home with its own config", () => {
    const home = tempDir("omo-home-");
    const worktrees = tempDir("omo-trees-");
    ensureDoriOmoConfig(home, worktrees);
    expect(configOf(home)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(configOf(worktrees)).toEqual({ formatOnMutation: { mode: "off" } });
  });

  test("a local lane start writes the harness config before opening the session", async () => {
    const { d, brief } = repoWorld();
    await startLane(d, "own-tree", brief, { group: "w1" });
    expect(configOf(d.store.root)).toEqual({ formatOnMutation: { mode: "off" } });
  });
});
