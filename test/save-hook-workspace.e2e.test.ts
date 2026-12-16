import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ensureDoriOmoConfig } from "../src/omo-workspace.ts";
import { tempDir } from "./temp-registry.ts";

const repoRoot = resolve(import.meta.dir, "..");
const gitBin = Bun.which("git");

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
const canRun = pluginPath !== undefined && gitBin !== null;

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
`;

test.skipIf(!canRun)(
  "a save through the omo-senpi write hook leaves a 2-space TS worktree clean and removable",
  async () => {
    const root = tempDir("dori-save-hook-");
    const main = join(root, "main");
    const worktree = join(root, "worktrees", "probe");
    const probe = [
      "export function probe(x: number): number {",
      "  if (x > 0) {",
      "    return x * 2;",
      "  }",
      "  return 0;",
      "}",
      "",
    ].join("\n");
    mkdirSync(main, { recursive: true });
    writeFileSync(join(main, "biome.jsonc"), readFileSync(join(repoRoot, "biome.jsonc"), "utf8"));
    writeFileSync(join(main, "package.json"), readFileSync(join(repoRoot, "package.json"), "utf8"));
    writeFileSync(join(main, ".gitignore"), "node_modules/\n.omo/\n");
    writeFileSync(join(main, "probe.ts"), probe);

    expect((await git(["init", "-b", "main"], main)).code).toBe(0);
    expect((await git(["-C", main, "config", "user.email", "test@example.invalid"])).code).toBe(0);
    expect((await git(["-C", main, "config", "user.name", "Dori Test"])).code).toBe(0);
    expect((await git(["-C", main, "config", "core.autocrlf", "false"])).code).toBe(0);
    expect((await git(["-C", main, "add", "biome.jsonc", "package.json", ".gitignore", "probe.ts"])).code).toBe(0);
    expect((await git(["-C", main, "commit", "-m", "base"])).code).toBe(0);
    const added = await git(["-C", main, "worktree", "add", "-b", "lane/probe", worktree, "HEAD"]);
    expect(added.code).toBe(0);
    ensureDoriOmoConfig(root, join(root, "worktrees"));
    const runner = join(root, "run-hook.mjs");
    writeFileSync(runner, HOOK_RUNNER);

    const hooked = await run([process.execPath, runner, pluginPath!, worktree, "probe.ts"], worktree);
    expect(hooked.code).toBe(0);
    expect(hooked.stdout).not.toContain("auto-formatted");
    expect(readFileSync(join(worktree, "probe.ts"), "utf8")).toBe(probe);
    expect(statSync(join(worktree, "probe.ts")).mode & 0o200).not.toBe(0);
    const diff = await git(["-C", worktree, "diff", "--exit-code"]);
    expect(diff.stdout).toBe("");
    expect(diff.code).toBe(0);

    writeFileSync(join(worktree, "probe.ts"), probe.replace("x * 2", "x * 3"));
    expect((await git(["-C", worktree, "add", "probe.ts"])).code).toBe(0);
    expect((await git(["-C", worktree, "commit", "-m", "lane change"])).code).toBe(0);
    const removed = await git(["-C", main, "worktree", "remove", worktree]);
    expect(removed.code).toBe(0);
    expect(existsSync(worktree)).toBe(false);
  },
);
