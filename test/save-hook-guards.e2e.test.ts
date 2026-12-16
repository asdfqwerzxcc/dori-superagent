import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { ensureDoriOmoConfig } from "../src/omo-workspace.ts";
import { Refusal } from "../src/refusal.ts";
import { withEnv } from "./lanes-setup.ts";
import { tempDir } from "./temp-registry.ts";

const repoRoot = resolve(import.meta.dir, "..");
const gitBin = Bun.which("git");
const binDir = join(repoRoot, "node_modules", ".bin");
const biomeBin = [process.platform === "win32" ? "biome.exe" : "biome", "biome.exe"].find((name) =>
  existsSync(join(binDir, name)),
);
const PROBE = "export const probe = (x:number):number=>{return x*2}\n";
const FORMATTED = "export const probe = (x: number): number => {\n  return x * 2;\n};\n";

const pluginPath = (() => {
  const candidates: string[] = [];
  const fromEnv = process.env["OMO_BIN"];
  if (fromEnv !== undefined && fromEnv !== "")
    candidates.push(join(dirname(fromEnv), "..", "plugin", "extensions", "omo.js"));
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
})();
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
  cwd: repo, registerFlag() {}, getFlag, registerTool() {},
  on(event, handler) { if (event === "tool_result") handlers.set("tool_result", handler); },
  registerCommand() {}, sendMessage() {}, sendUserMessage() {}, sessionContext: {}, logger,
};
lsp.register(api, { logger, config: { getFlag } });
const handler = handlers.get("tool_result");
if (!handler) throw new Error("no tool_result handler");
const event = {
  toolCallId: "call-1", toolName: "write",
  input: { path: file, content: readFileSync(repo + "/" + file, "utf8") },
  content: [{ type: "text", text: "Successfully wrote to " + file }],
  isError: false,
};
const result = await handler(event, { cwd: repo });
process.stdout.write(JSON.stringify(result ?? null));
process.exit(0);
`;

const setupRepo = async (repo: string, ignore: string): Promise<void> => {
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "biome.jsonc"), readFileSync(join(repoRoot, "biome.jsonc"), "utf8"));
  writeFileSync(join(repo, "package.json"), readFileSync(join(repoRoot, "package.json"), "utf8"));
  writeFileSync(join(repo, ".gitignore"), ignore);
  writeFileSync(join(repo, "probe.ts"), PROBE);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "user.name", "Dori Test"],
    ["config", "core.autocrlf", "false"],
    ["add", "biome.jsonc", "package.json", ".gitignore", "probe.ts"],
    ["commit", "-m", "base"],
  ])
    expect((await git(["-C", repo, ...args])).code).toBe(0);
};

const hookIn = (home: string, runner: string, repo: string) => {
  const childEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${delimiter}${process.env["PATH"] ?? process.env["Path"] ?? ""}`,
  };
  return () => run([process.execPath, runner, pluginPath!, repo, "probe.ts"], repo, childEnv);
};

test.skipIf(!canRun && !required)(
  "an unignored git repo refuses because the real hook would otherwise format",
  async () => {
    if (!canRun) throw new Error("real omo-senpi hook e2e needs the omo plugin, git and biome");
    const home = tempDir("dori-hook-home-");
    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      const repo = join(home, "repo");
      await setupRepo(repo, "node_modules/\n");
      const runner = join(home, "run-hook.mjs");
      writeFileSync(runner, HOOK_RUNNER);
      const hook = hookIn(home, runner, repo);
      const formatted = await hook();
      expect(formatted.code).toBe(0);
      expect(formatted.stdout).toContain("auto-formatted");
      expect(readFileSync(join(repo, "probe.ts"), "utf8")).toBe(FORMATTED);
      writeFileSync(join(repo, "probe.ts"), PROBE);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(Refusal);
      expect(existsSync(join(repo, ".omo"))).toBe(false);
      expect((await git(["-C", repo, "status", "--porcelain"])).stdout).toBe("");
    });
  },
);

test.skipIf(!canRun && !required)(
  "an enabling config above the git top is walked and disabled before the hook runs",
  async () => {
    if (!canRun) throw new Error("real omo-senpi hook e2e needs the omo plugin, git and biome");
    const home = tempDir("dori-hook-home-");
    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      const mid = join(home, "work");
      const repo = join(mid, "repo");
      mkdirSync(join(mid, ".omo"), { recursive: true });
      writeFileSync(join(mid, ".omo", "omo.json"), JSON.stringify({ formatOnMutation: { mode: "best-effort" } }));
      await setupRepo(repo, "node_modules/\n");
      const runner = join(home, "run-hook.mjs");
      writeFileSync(runner, HOOK_RUNNER);
      const hook = hookIn(home, runner, repo);
      const before = await hook();
      expect(before.stdout).toContain("auto-formatted");
      expect(readFileSync(join(repo, "probe.ts"), "utf8")).toBe(FORMATTED);
      writeFileSync(join(repo, "probe.ts"), PROBE);
      ensureDoriOmoConfig(join(home, "dori"), undefined, repo);
      expect(readFileSync(join(mid, ".omo", "omo.json"), "utf8")).toMatch(/"mode"\s*:\s*"off"/);
      const after = await hook();
      expect(after.code).toBe(0);
      expect(after.stdout).not.toContain("auto-formatted");
      expect(readFileSync(join(repo, "probe.ts"), "utf8")).toBe(PROBE);
    });
  },
);

test.skipIf(!canRun && !required)(
  "a [senpi]-only enabling user config refuses and stops formatting once its mode is off",
  async () => {
    if (!canRun) throw new Error("real omo-senpi hook e2e needs the omo plugin, git and biome");
    const home = tempDir("dori-hook-home-");
    await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      const repo = join(home, "repo");
      mkdirSync(join(home, ".omo"), { recursive: true });
      const userConfig = join(home, ".omo", "omo.json");
      writeFileSync(userConfig, JSON.stringify({ "[senpi]": { formatOnMutation: { mode: "best-effort" } } }));
      await setupRepo(repo, "node_modules/\n");
      const runner = join(home, "run-hook.mjs");
      writeFileSync(runner, HOOK_RUNNER);
      const hook = hookIn(home, runner, repo);
      const before = await hook();
      expect(before.stdout).toContain("auto-formatted");
      expect(readFileSync(join(repo, "probe.ts"), "utf8")).toBe(FORMATTED);
      writeFileSync(join(repo, "probe.ts"), PROBE);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(userConfig);
      writeFileSync(userConfig, JSON.stringify({ "[senpi]": { formatOnMutation: { mode: "off" } } }));
      ensureDoriOmoConfig(join(home, "dori"), undefined, repo);
      const after = await hook();
      expect(after.code).toBe(0);
      expect(after.stdout).not.toContain("auto-formatted");
      expect(readFileSync(join(repo, "probe.ts"), "utf8")).toBe(PROBE);
    });
  },
);
