import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { ensureDoriOmoConfig } from "../src/omo-workspace.ts";
import { tempDir } from "./temp-registry.ts";

const repoRoot = resolve(import.meta.dir, "..");
const gitBin = Bun.which("git");
const binDir = join(repoRoot, "node_modules", ".bin");
const biomeBin = [process.platform === "win32" ? "biome.exe" : "biome", "biome.exe"].find((name) =>
  existsSync(join(binDir, name)),
);
const PROBE = "export const probe = (x:number):number=>{return x*2}\n";
const FORMATTED = "export const probe = (x: number): number => {\n  return x * 2;\n};\n";

function locatePlugin(): string | undefined {
  const candidates: string[] = [];
  const fromEnv = process.env["OMO_BIN"];
  if (fromEnv !== undefined && fromEnv !== "") {
    candidates.push(join(dirname(fromEnv), "..", "plugin", "extensions", "omo.js"));
  }
  const omo = Bun.which("omo");
  if (omo !== null) {
    try {
      const dir = dirname(realpathSync(omo));
      candidates.push(join(dir, "..", "plugin", "extensions", "omo.js"));
      candidates.push(join(dir, "..", "omo-ai", "plugin", "extensions", "omo.js"));
    } catch {
      return undefined;
    }
  }
  return candidates.find((path) => existsSync(path));
}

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

const HOOK_RUNNER = `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [pluginPath, repo, file] = process.argv.slice(2);
const plugin = await import(pathToFileURL(pluginPath).href);
const lsp = plugin.omoSenpiComponents.find((component) => component?.name === "lsp");
if (!lsp) throw new Error("omo-senpi lsp component not found");
const handlers = new Map();
const getFlag = (name) => !name.endsWith("post-edit-diagnostics-enabled");
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const api = {
  cwd: repo,
  registerFlag() {},
  getFlag,
  registerTool() {},
  on(event, handler) { if (event === "tool_result") handlers.set("tool_result", handler); },
  registerCommand() {},
  sendMessage() {},
  sendUserMessage() {},
  sessionContext: {},
  logger,
};
lsp.register(api, { logger, config: { getFlag } });
const handler = handlers.get("tool_result");
if (!handler) throw new Error("no tool_result handler");
const event = {
  toolCallId: "call-1",
  toolName: "write",
  input: { path: file, content: readFileSync(repo + "/" + file, "utf8") },
  content: [{ type: "text", text: "Successfully wrote to " + file }],
  isError: false,
};
const result = await handler(event, { cwd: repo });
process.stdout.write(JSON.stringify(result ?? null));
process.exit(0);
`;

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
    const childEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PATH: `${binDir}${delimiter}${process.env["PATH"] ?? process.env["Path"] ?? ""}`,
    };
    const hook = () => run([process.execPath, runner, pluginPath!, worktree, "probe.ts"], worktree, childEnv);

    mkdirSync(join(root, ".omo"), { recursive: true });
    writeFileSync(join(root, ".omo", "omo.json"), JSON.stringify({ formatOnMutation: { mode: "best-effort" } }));
    const formatted = await hook();
    expect(formatted.code).toBe(0);
    expect(formatted.stdout).toContain("auto-formatted");
    expect(readFileSync(probe, "utf8")).toBe(FORMATTED);

    ensureDoriOmoConfig(root, join(root, "worktrees"));
    writeFileSync(probe, PROBE);
    const off = await hook();
    expect(off.code).toBe(0);
    expect(off.stdout).not.toContain("auto-formatted");
    expect(readFileSync(probe, "utf8")).toBe(PROBE);
    expect(statSync(probe).mode & 0o200).not.toBe(0);
    const diff = await git(["-C", worktree, "diff", "--exit-code"]);
    expect(diff.stdout).toBe("");
    expect(diff.code).toBe(0);

    writeFileSync(probe, FORMATTED);
    expect((await git(["-C", worktree, "add", "probe.ts"])).code).toBe(0);
    expect((await git(["-C", worktree, "commit", "-m", "lane change"])).code).toBe(0);
    expect((await git(["-C", main, "worktree", "remove", worktree])).code).toBe(0);
    expect(existsSync(worktree)).toBe(false);
  },
);
