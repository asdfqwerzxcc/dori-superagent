import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { ensureDoriOmoConfig } from "../src/omo-workspace.ts";
import { HOOK_RUNNER, PROBE, TABS_FORMATTED, locatePlugin, setupLspFixture } from "./save-hook-fixture.ts";
import { tempDir } from "./temp-registry.ts";

const repoRoot = resolve(import.meta.dir, "..");
const gitBin = Bun.which("git");
const binDir = join(repoRoot, "node_modules", ".bin");
const biomeBin = [process.platform === "win32" ? "biome.exe" : "biome", "biome.exe"].find((name) =>
  existsSync(join(binDir, name)),
);
const pluginPath = locatePlugin();
const canRun = pluginPath !== undefined && gitBin !== null && biomeBin !== undefined;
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

const git = (argv: readonly string[], cwd = repoRoot) => run([gitBin ?? "git", ...argv], cwd);

test.skipIf(!canRun && !required)(
  "the omo-senpi write hook formats in best-effort, stops in off, and the worktree removes without read-only files",
  async () => {
    if (!canRun)
      throw new Error(
        "real omo-senpi hook e2e needs the omo plugin, git and biome (bun install; bun add -g --trust omo-ai)",
      );
    const home = tempDir("dori-save-hook-home-");
    const root = join(home, "dori");
    const main = join(root, "main");
    const worktree = join(root, "worktrees", "probe");
    const probe = join(worktree, "probe.ts");
    mkdirSync(main, { recursive: true });
    writeFileSync(join(main, "biome.jsonc"), readFileSync(join(repoRoot, "biome.jsonc"), "utf8"));
    writeFileSync(join(main, "package.json"), readFileSync(join(repoRoot, "package.json"), "utf8"));
    writeFileSync(join(main, ".gitignore"), "node_modules/\n.omo/\n");
    writeFileSync(join(main, "probe.ts"), PROBE);

    expect((await git(["init", "-b", "main"], main)).code).toBe(0);
    expect((await git(["-C", main, "config", "user.email", "test@example.invalid"])).code).toBe(0);
    expect((await git(["-C", main, "config", "user.name", "Dori Test"])).code).toBe(0);
    expect((await git(["-C", main, "config", "core.autocrlf", "false"])).code).toBe(0);
    expect((await git(["-C", main, "add", "biome.jsonc", "package.json", ".gitignore", "probe.ts"])).code).toBe(0);
    expect((await git(["-C", main, "commit", "-m", "base"])).code).toBe(0);
    const added = await git(["-C", main, "worktree", "add", "-b", "lane/probe", worktree, "HEAD"]);
    expect(added.code).toBe(0);

    const runner = join(root, "run-hook.mjs");
    writeFileSync(runner, HOOK_RUNNER);
    const lspBin = setupLspFixture(home);
    const optionsLog = join(root, "lsp-options.log");
    const childEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PATH: `${lspBin}${delimiter}${binDir}${delimiter}${process.env["PATH"] ?? process.env["Path"] ?? ""}`,
      LSP_TEST_LOG: optionsLog,
    };
    const hook = () => run([process.execPath, runner, pluginPath!, worktree, "probe.ts"], worktree, childEnv);

    mkdirSync(join(root, ".omo"), { recursive: true });
    writeFileSync(join(root, ".omo", "omo.json"), JSON.stringify({ formatOnMutation: { mode: "best-effort" } }));
    const formatted = await hook();
    expect(formatted.code).toBe(0);
    expect(formatted.stdout).toContain("auto-formatted");
    expect(readFileSync(probe, "utf8")).toBe(TABS_FORMATTED);
    const options = JSON.parse(readFileSync(optionsLog, "utf8").trim().split("\n")[0] ?? "{}") as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({ tabSize: 4, insertSpaces: false });

    ensureDoriOmoConfig(root, join(root, "worktrees"));
    writeFileSync(probe, PROBE);
    const off = await hook();
    expect(off.code).toBe(0);
    expect(off.stdout).not.toContain("auto-formatted");
    expect(readFileSync(probe, "utf8")).toBe(PROBE);
    expect(readFileSync(optionsLog, "utf8").trim().split("\n")).toHaveLength(1);
    expect(statSync(probe).mode & 0o200).not.toBe(0);
    const diff = await git(["-C", worktree, "diff", "--exit-code"]);
    expect(diff.stdout).toBe("");
    expect(diff.code).toBe(0);

    writeFileSync(probe, TABS_FORMATTED);
    expect((await git(["-C", worktree, "add", "probe.ts"])).code).toBe(0);
    expect((await git(["-C", worktree, "commit", "-m", "lane change"])).code).toBe(0);
    expect((await git(["-C", main, "worktree", "remove", worktree])).code).toBe(0);
    expect(existsSync(worktree)).toBe(false);
  },
);
