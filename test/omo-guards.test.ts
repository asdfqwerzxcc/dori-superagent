import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { activeProfile } from "../src/omo-config-layers.ts";
import { contains, gitSafeToWrite, protectedRoot } from "../src/omo-guards.ts";
import { assertEffectiveFormattingOff } from "../src/omo-effective.ts";
import { hasEnabledFormatOnMutation } from "../src/omo-jsonc.ts";
import { ensureDoriOmoConfig, ensureNoMutationFormat } from "../src/omo-workspace.ts";
import { Refusal } from "../src/refusal.ts";
import { withEnv } from "./lanes-setup.ts";
import { tempDir } from "./temp-registry.ts";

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

const asHome = (home: string, run: () => Promise<void> | void) =>
  withEnv({ HOME: home, USERPROFILE: home }, async () => {
    await run();
  });

describe("omo guards", () => {
  test("contains keeps children whose names start with .. inside their parent", () => {
    expect(contains("C:/x", "C:/x/..foo")).toBe(true);
    expect(contains("C:/x", "C:/x/sub/file")).toBe(true);
    expect(contains("C:/x", "C:/x/..")).toBe(false);
    expect(contains("C:/x", "C:/xy/file")).toBe(false);
    expect(protectedRoot(join(homedir(), ".omo", "..foo"))).toBe(true);
  });

  test("git safety fails closed when git cannot answer and leaves tracked configs untouched", async () => {
    const repo = tempDir("omo-guards-");
    const text = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    initRepo(repo, { ".omo/omo.jsonc": text, "keep.txt": "keep" });
    const path = join(repo, ".omo", "omo.jsonc");
    await withEnv({ PATH: "" }, async () => {
      expect(gitSafeToWrite(repo, path)).toBe(false);
      expect(ensureNoMutationFormat(repo)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(text);
    });
  });

  test("refuses an untracked unignored config in a harness checkout", async () => {
    const home = tempDir("omo-home-");
    const doriHome = join(home, "dori");
    const repo = join(doriHome, "repo");
    const text = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    initRepo(repo, { "keep.txt": "keep" });
    mkdirSync(join(repo, ".omo"), { recursive: true });
    writeFileSync(join(repo, ".omo", "omo.jsonc"), text);
    await asHome(home, async () => {
      expect(() => ensureDoriOmoConfig(doriHome, undefined, repo)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(doriHome, undefined, repo)).toThrow("formatOnMutation");
      expect(() => ensureDoriOmoConfig(doriHome, undefined, repo)).toThrow("gitignored");
      expect(readFileSync(join(repo, ".omo", "omo.jsonc"), "utf8")).toBe(text);
      expect(git(repo, "status", "--porcelain")).toContain("?? .omo/");
    });
  });

  test("a subdirectory cwd sees and refuses a tracked overriding config at the repo root", async () => {
    const home = tempDir("omo-home-");
    const repo = join(home, "dori", "repo");
    const app = join(repo, "packages", "app");
    const text = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    initRepo(repo, { ".omo/omo.jsonc": text, "packages/app/keep.txt": "keep" });
    await asHome(home, async () => {
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, app)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, app)).toThrow(join(repo, ".omo", "omo.jsonc"));
      expect(readFileSync(join(repo, ".omo", "omo.jsonc"), "utf8")).toBe(text);
      expect(git(repo, "status", "--porcelain")).toBe("");
    });
  });

  test("walks above the git top, updating a writable enabling config and refusing a tracked one", async () => {
    const home = tempDir("omo-home-");
    const mid = join(home, "dori", "work");
    const repo = join(mid, "repo");
    initRepo(repo, { ".gitignore": "node_modules/\n", "keep.txt": "keep" });
    mkdirSync(join(mid, ".omo"), { recursive: true });
    writeFileSync(join(mid, ".omo", "omo.json"), '{"formatOnMutation":{"mode":"best-effort"}}');
    await asHome(home, async () => {
      ensureDoriOmoConfig(join(home, "dori"), undefined, repo);
      expect(readFileSync(join(mid, ".omo", "omo.json"), "utf8")).toContain('"mode":"off"');
      expect(git(repo, "status", "--porcelain")).toBe("");
    });

    const outer = join(home, "dori", "outer");
    const inner = join(outer, "repo");
    const text = '{"formatOnMutation":{"mode":"best-effort"}}\n';
    initRepo(outer, { ".omo/omo.jsonc": text });
    initRepo(inner, { ".gitignore": "node_modules/\n", "keep.txt": "keep" });
    await asHome(home, async () => {
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, inner)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, inner)).toThrow(join(outer, ".omo", "omo.jsonc"));
      expect(readFileSync(join(outer, ".omo", "omo.jsonc"), "utf8")).toBe(text);
    });
  });

  test("keeps tracked formatOnMutation objects without a mode key untouched under harness off", async () => {
    const home = tempDir("omo-home-");
    await asHome(home, async () => {
      for (const text of ['{"formatOnMutation":{"languages":{"python":false}}}\n', '{"formatOnMutation":{}}\n']) {
        const repo = join(home, "dori", `repo-${Math.random().toString(36).slice(2)}`);
        initRepo(repo, { ".omo/omo.jsonc": text });
        expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).not.toThrow();
        expect(readFileSync(join(repo, ".omo", "omo.jsonc"), "utf8")).toBe(text);
        expect(git(repo, "status", "--porcelain")).toBe("");
      }
    });
  });

  test("surfaces a malformed tracked config as a Refusal naming the file", async () => {
    const home = tempDir("omo-home-");
    const repo = join(home, "dori", "repo");
    const text = "{ not json\n";
    initRepo(repo, { ".omo/omo.jsonc": text });
    await asHome(home, async () => {
      expect(ensureNoMutationFormat(repo)).toBe(false);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(join(repo, ".omo", "omo.jsonc"));
      expect(readFileSync(join(repo, ".omo", "omo.jsonc"), "utf8")).toBe(text);
    });
  });

  test("honors section merges: a [senpi]-only user config refuses even with a root mode-off project config", async () => {
    const home = tempDir("omo-home-");
    const repo = join(home, "dori", "repo");
    initRepo(repo, { ".gitignore": "node_modules/\n", "keep.txt": "keep" });
    mkdirSync(join(home, ".omo"), { recursive: true });
    const config = join(home, ".omo", "omo.json");
    writeFileSync(config, JSON.stringify({ "[senpi]": { formatOnMutation: { mode: "best-effort" } } }));
    await asHome(home, async () => {
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(config);
      writeFileSync(config, JSON.stringify({ "[senpi]": { formatOnMutation: { mode: "off" } } }));
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).not.toThrow();
      expect(git(repo, "status", "--porcelain")).toBe("");
    });
  });

  test("refuses a tracked ancestor [senpi]-only enabling config over an inner mode-off config", async () => {
    const home = tempDir("omo-home-");
    const outer = join(home, "dori", "outer");
    const inner = join(outer, "repo");
    const section = '{"[senpi]":{"formatOnMutation":{"mode":"best-effort"}}}\n';
    initRepo(outer, { ".omo/omo.jsonc": section });
    initRepo(inner, { ".gitignore": ".omo/\n", "keep.txt": "keep" });
    await asHome(home, async () => {
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, inner)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, inner)).toThrow(join(outer, ".omo", "omo.jsonc"));
      expect(readFileSync(join(outer, ".omo", "omo.jsonc"), "utf8")).toBe(section);
    });
  });

  test("skips __proto__/constructor/prototype keys during layer merge and refuses the crafted config", async () => {
    const crafted =
      '{"formatOnMutation":{"languages":{"python":false}},"[senpi]":{"formatOnMutation":{"__proto__":{"mode":"off"},"constructor":{"prototype":{"mode":"off"}},"prototype":{"mode":"off"}}}}\n';
    expect(hasEnabledFormatOnMutation(crafted)).toBe(true);
    const home = tempDir("omo-home-");
    const repo = join(home, "dori", "repo");
    initRepo(repo, { ".omo/omo.jsonc": crafted });
    const path = join(repo, ".omo", "omo.jsonc");
    await asHome(home, async () => {
      expect(() => assertEffectiveFormattingOff(repo, (dir) => (dir === repo ? path : undefined))).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).not.toThrow();
      expect(readFileSync(path, "utf8")).toBe(crafted);
      expect(git(repo, "status", "--porcelain")).toBe("");
    });
  });

  test("reads the agent-dir user config when agentDirOnly is enabled", async () => {
    const home = tempDir("omo-home-");
    const repo = join(home, "dori", "repo");
    initRepo(repo, { ".gitignore": "node_modules/\n", "keep.txt": "keep" });
    const agent = join(home, "agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ contextFiles: { agentDirOnly: true } }));
    writeFileSync(
      join(agent, "omo.json"),
      JSON.stringify({ "[senpi]": { formatOnMutation: { mode: "best-effort" } } }),
    );
    await withEnv(
      {
        HOME: home,
        USERPROFILE: home,
        OMO_CODING_AGENT_DIR: agent,
        OMO_CONTEXT_FILES_AGENT_DIR_ONLY: undefined,
        SENPI_CODING_AGENT_DIR: undefined,
        PI_CODING_AGENT_DIR: undefined,
      },
      async () => {
        expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(Refusal);
        expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(join(agent, "omo.json"));
      },
    );
  });

  test("does not skip a [senpi] section when [native] is malformed", async () => {
    const home = tempDir("omo-home-");
    const repo = join(home, "dori", "repo");
    const text = '{"[native]":null,"[senpi]":{"formatOnMutation":{"mode":"best-effort"}}}\n';
    expect(hasEnabledFormatOnMutation(text)).toBe(true);
    initRepo(repo, { ".omo/omo.jsonc": text });
    await asHome(home, async () => {
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(Refusal);
      expect(() => ensureDoriOmoConfig(join(home, "dori"), undefined, repo)).toThrow(join(repo, ".omo", "omo.jsonc"));
      expect(readFileSync(join(repo, ".omo", "omo.jsonc"), "utf8")).toBe(text);
    });
  });

  test("profile env names are exact and only the empty string is absent", () => {
    expect(activeProfile({ OMO_PROFILE: " alt\n" })).toBe(" alt\n");
    expect(activeProfile({ OMO_PROFILE: "", OCX_PROFILE: " alt\n" })).toBe(" alt\n");
    expect(activeProfile({ OMO_PROFILE: "" })).toBeUndefined();
  });
});
