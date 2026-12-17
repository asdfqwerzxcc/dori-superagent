import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { ensureDoriOmoConfig } from "../src/omo-workspace.ts";
import { Refusal } from "../src/refusal.ts";
import { HOOK_RUNNER, PROBE, TABS_FORMATTED, locatePlugin, setupLspFixture } from "./save-hook-fixture.ts";
import { withEnv } from "./lanes-setup.ts";
import { tempDir } from "./temp-registry.ts";

const repoRoot = resolve(import.meta.dir, "..");
const gitBin = Bun.which("git");
const pluginPath = locatePlugin();
const canRun = pluginPath !== undefined && gitBin !== null;
const required = process.env["DORI_REQUIRE_OMO_E2E"] === "1";

async function run(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const proc = Bun.spawn([...argv], { cwd, env, windowsHide: true, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

const git = (argv: readonly string[], cwd: string = repoRoot) => run([gitBin ?? "git", ...argv], cwd);

const setupRepo = async (repo: string, ignore: string, extra: Record<string, string> = {}): Promise<void> => {
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "biome.jsonc"), readFileSync(join(repoRoot, "biome.jsonc"), "utf8"));
  writeFileSync(join(repo, "package.json"), readFileSync(join(repoRoot, "package.json"), "utf8"));
  writeFileSync(join(repo, ".gitignore"), ignore);
  writeFileSync(join(repo, "probe.ts"), PROBE);
  for (const [name, text] of Object.entries(extra)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "user.name", "Dori Test"],
    ["config", "core.autocrlf", "false"],
    ["add", "-A"],
    ["commit", "-m", "base"],
  ])
    expect((await git(["-C", repo, ...args])).code).toBe(0);
};

const addWorktree = async (main: string, worktree: string): Promise<void> => {
  expect((await git(["-C", main, "worktree", "add", "-b", "lane/probe", worktree, "HEAD"])).code).toBe(0);
};

const hookIn = (home: string, repo: string, optionsLog: string) => {
  const lspBin = setupLspFixture(home);
  const runner = join(home, "run-hook.mjs");
  writeFileSync(runner, HOOK_RUNNER);
  const childEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${lspBin}${delimiter}${process.env["PATH"] ?? process.env["Path"] ?? ""}`,
    LSP_TEST_LOG: optionsLog,
  };
  return () => run([process.execPath, runner, pluginPath!, repo, "probe.ts"], repo, childEnv);
};

test.skipIf(!canRun && !required)(
  "a tracked enabling config in a harness worktree refuses and the real hook writes tabs",
  async () => {
    if (!canRun) throw new Error("real omo-senpi hook e2e needs the omo plugin and git");
    const home = tempDir("dori-hook-home-");
    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      const root = join(home, "dori");
      const main = join(root, "main");
      const worktree = join(root, "worktrees", "probe");
      const tracked = '{"formatOnMutation":{"mode":"best-effort"}}\n';
      await setupRepo(main, "node_modules/\n", { ".omo/omo.jsonc": tracked });
      await addWorktree(main, worktree);
      const hook = hookIn(home, worktree, join(home, "lsp-options.log"));
      const formatted = await hook();
      expect(formatted.code).toBe(0);
      expect(formatted.stdout).toContain("auto-formatted");
      expect(readFileSync(join(worktree, "probe.ts"), "utf8")).toBe(TABS_FORMATTED);
      writeFileSync(join(worktree, "probe.ts"), PROBE);
      expect(() => ensureDoriOmoConfig(root, join(root, "worktrees"), worktree)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(root, join(root, "worktrees"), worktree)).toThrow(
        join(worktree, ".omo", "omo.jsonc"),
      );
      expect(readFileSync(join(worktree, ".omo", "omo.jsonc"), "utf8")).toBe(tracked);
      expect((await git(["-C", worktree, "status", "--porcelain"])).stdout).toBe("");
    });
  },
);

test.skipIf(!canRun && !required)(
  "an enabling config above the git top is updated and disables the real hook",
  async () => {
    if (!canRun) throw new Error("real omo-senpi hook e2e needs the omo plugin and git");
    const home = tempDir("dori-hook-home-");
    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      const root = join(home, "dori");
      const worktrees = join(root, "worktrees");
      const main = join(root, "main");
      const worktree = join(worktrees, "probe");
      await setupRepo(main, "node_modules/\n");
      mkdirSync(join(worktrees, ".omo"), { recursive: true });
      const config = join(worktrees, ".omo", "omo.json");
      writeFileSync(config, '{"formatOnMutation":{"mode":"best-effort"}}\n');
      await addWorktree(main, worktree);
      const hook = hookIn(home, worktree, join(home, "lsp-options.log"));
      const before = await hook();
      expect(before.stdout).toContain("auto-formatted");
      expect(readFileSync(join(worktree, "probe.ts"), "utf8")).toBe(TABS_FORMATTED);
      writeFileSync(join(worktree, "probe.ts"), PROBE);
      ensureDoriOmoConfig(root, worktrees, worktree);
      expect(readFileSync(config, "utf8")).toMatch(/"mode"\s*:\s*"off"/);
      const after = await hook();
      expect(after.code).toBe(0);
      expect(after.stdout).not.toContain("auto-formatted");
      expect(readFileSync(join(worktree, "probe.ts"), "utf8")).toBe(PROBE);
    });
  },
);

test.skipIf(!canRun && !required)(
  "a [senpi]-only enabling user config refuses and stops formatting once its mode is off",
  async () => {
    if (!canRun) throw new Error("real omo-senpi hook e2e needs the omo plugin and git");
    const home = tempDir("dori-hook-home-");
    await withEnv(
      {
        HOME: home,
        USERPROFILE: home,
        OMO_CODING_AGENT_DIR: undefined,
        SENPI_CODING_AGENT_DIR: undefined,
        PI_CODING_AGENT_DIR: undefined,
      },
      async () => {
        const root = join(home, "dori");
        const worktrees = join(root, "worktrees");
        const main = join(root, "main");
        const worktree = join(worktrees, "probe");
        mkdirSync(join(home, ".omo"), { recursive: true });
        const userConfig = join(home, ".omo", "omo.json");
        writeFileSync(userConfig, JSON.stringify({ "[senpi]": { formatOnMutation: { mode: "best-effort" } } }));
        await setupRepo(main, "node_modules/\n");
        await addWorktree(main, worktree);
        const hook = hookIn(home, worktree, join(home, "lsp-options.log"));
        const before = await hook();
        expect(before.stdout).toContain("auto-formatted");
        expect(readFileSync(join(worktree, "probe.ts"), "utf8")).toBe(TABS_FORMATTED);
        writeFileSync(join(worktree, "probe.ts"), PROBE);
        expect(() => ensureDoriOmoConfig(root, worktrees, worktree)).toThrow(Refusal);
        expect(() => ensureDoriOmoConfig(root, worktrees, worktree)).toThrow(userConfig);
        writeFileSync(userConfig, JSON.stringify({ "[senpi]": { formatOnMutation: { mode: "off" } } }));
        ensureDoriOmoConfig(root, worktrees, worktree);
        const after = await hook();
        expect(after.code).toBe(0);
        expect(after.stdout).not.toContain("auto-formatted");
        expect(readFileSync(join(worktree, "probe.ts"), "utf8")).toBe(PROBE);
      },
    );
  },
);
