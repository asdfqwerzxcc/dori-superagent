import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { review } from "../src/review-pr.ts";
import {
  cleanupReviewSandbox,
  removeReviewSandbox,
  reviewerEnvironment,
  reviewSandbox,
} from "../src/review-sandbox.ts";
import type { ExecOptions } from "../src/runtime/exec.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";
import { tempDir } from "./temp-registry.ts";

const head = "d".repeat(40);
const ghNames = process.platform === "win32" ? ["gh.exe", "gh.cmd", "gh"] : ["gh"];

function github(w: World): void {
  w.gh = (argv) => {
    if (argv[1] === "view")
      return {
        code: 0,
        stdout: argv.includes("headRefOid")
          ? JSON.stringify({ headRefOid: head })
          : JSON.stringify({ title: "t", body: "b", headRefName: "feature/x" }),
      };
    if (argv[1] === "diff") return { code: 0, stdout: "diff --git a/x b/x" };
    return { code: 1, stdout: "" };
  };
}

const pathKey = (): string => Object.keys(process.env).find((k) => /^path$/i.test(k)) ?? "PATH";
const envPath = (env: Record<string, string>): string =>
  Object.entries(env).find(([k]) => /^path$/i.test(k))?.[1] ?? "";

/** A PATH with one directory that holds a gh binary, one that must survive, then the host's own. */
function withPlantedGh(): { ghBin: string; keep: string; restore: () => void } {
  const root = tempDir("dori-gh-");
  const ghBin = join(root, "gh-bin");
  const keep = join(root, "keep-bin");
  mkdirSync(ghBin);
  mkdirSync(keep);
  writeFileSync(join(ghBin, ghNames[0]!), "");
  const key = pathKey();
  const before = process.env[key];
  const savedToken = process.env["GH_TOKEN"];
  const savedGithubToken = process.env["GITHUB_TOKEN"];
  process.env[key] = [ghBin, keep, before ?? ""].join(delimiter);
  process.env["GH_TOKEN"] = "ghp_test";
  process.env["GITHUB_TOKEN"] = "ghp_test";
  return {
    ghBin,
    keep,
    restore: () => {
      process.env[key] = before ?? "";
      if (savedToken === undefined) delete process.env["GH_TOKEN"];
      else process.env["GH_TOKEN"] = savedToken;
      if (savedGithubToken === undefined) delete process.env["GITHUB_TOKEN"];
      else process.env["GITHUB_TOKEN"] = savedGithubToken;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("the reviewer's tools and environment", () => {
  test("it gets a shell and an environment that cannot authenticate to GitHub", async () => {
    const { w, d } = setup();
    github(w);
    const planted = withPlantedGh();
    let seen: ExecOptions | undefined;
    let argv: readonly string[] = [];
    let configDir: string | undefined;
    let configEmpty: boolean | undefined;
    let configExists: boolean | undefined;
    let cwd: string | undefined;
    try {
      w.reviewer = (callArgv, options) => {
        argv = callArgv;
        seen = options;
        cwd = options?.cwd;
        configDir = options?.env?.["GH_CONFIG_DIR"];
        configEmpty = configDir === undefined ? undefined : readdirSync(configDir).length === 0;
        configExists = configDir === undefined ? undefined : existsSync(configDir);
        return { code: 0, stdout: "VERDICT: CLEAR" };
      };
      expect((await review(d, "o/r#9")).verdict).toBe("CLEAR");
    } finally {
      planted.restore();
    }

    const tools = argv[argv.indexOf("--tools") + 1] ?? "";
    expect(tools.split(",")).toContain("bash");

    const env = seen?.env;
    expect(env).toBeDefined();
    expect(env?.["GH_TOKEN"]).toBeUndefined();
    expect(env?.["GITHUB_TOKEN"]).toBeUndefined();
    // The only gh_/token name left is the empty config dir we set ourselves.
    const suspicious = Object.keys(env ?? {}).filter((k) => /token|gh_/i.test(k));
    expect(suspicious).toEqual(["GH_CONFIG_DIR"]);
    const entries = envPath(env ?? {}).split(delimiter);
    expect(entries).not.toContain(planted.ghBin);
    expect(entries).toContain(planted.keep);
    for (const entry of entries) expect(ghNames.some((name) => existsSync(join(entry, name)))).toBe(false);
    expect(cwd).toBeDefined();
    expect(configDir?.startsWith(cwd!)).toBe(true);
    expect(configExists).toBe(true);
    expect(configEmpty).toBe(true);
  });

  test("the built-in reviewer gets a shared per-repository CARGO_TARGET_DIR that cleanup leaves intact", async () => {
    const { w, d } = setup();
    github(w);
    let cwd: string | undefined;
    let cache: string | undefined;
    let marker: string | undefined;
    w.reviewer = (_argv, options) => {
      cwd = options?.cwd;
      cache = options?.env?.["CARGO_TARGET_DIR"];
      if (cache !== undefined) {
        mkdirSync(cache, { recursive: true });
        marker = join(cache, "reviewer-marker.txt");
        writeFileSync(marker, "warm");
      }
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect((await review(d, "o/r#9")).verdict).toBe("CLEAR");
    expect(cwd).toBeDefined();
    expect(cache).toBeDefined();
    expect(cache!.startsWith(join(d.store.root, "review-cache"))).toBe(true);
    expect(cache!.startsWith(cwd!)).toBe(false);
    expect(existsSync(cache!)).toBe(true);
    expect(existsSync(cwd!)).toBe(false);
    expect(marker).toBeDefined();
    expect(readFileSync(marker!, "utf8")).toBe("warm");
  });

  test("reviewers of one repository share the cargo cache and another repository gets its own", async () => {
    const { d } = setup();
    const first = await reviewSandbox(d, { repo: "o/r", number: 1, sha: head, pr: "t", diff: "d" });
    const second = await reviewSandbox(d, { repo: "o/r", number: 2, sha: head, pr: "t", diff: "d" });
    const other = await reviewSandbox(d, { repo: "o/other", number: 3, sha: head, pr: "t", diff: "d" });
    expect(first.cargoTargetDir).toBe(second.cargoTargetDir);
    expect(first.cargoTargetDir).not.toBe(other.cargoTargetDir);
    expect(first.cargoTargetDir.startsWith(join(d.store.root, "review-cache"))).toBe(true);
    expect(existsSync(first.cargoTargetDir)).toBe(true);
    const marker = join(first.cargoTargetDir, "shared.txt");
    writeFileSync(marker, "kept");
    expect(cleanupReviewSandbox(d.store.root, first.dir, "job-1").removed).toBe(true);
    expect(cleanupReviewSandbox(d.store.root, second.dir, "job-2").removed).toBe(true);
    expect(cleanupReviewSandbox(d.store.root, other.dir, "job-3").removed).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("kept");
  });

  test("reviewerEnvironment sets the shared cargo target dir and still drops GitHub credentials", () => {
    const root = tempDir("dori-env-");
    const dir = join(root, "sandbox");
    const cache = join(root, "review-cache", "repo", "cargo-target");
    const env = reviewerEnvironment(
      dir,
      { PATH: process.env["PATH"] ?? "", GH_TOKEN: "ghp_test", GITHUB_TOKEN: "ghp_test", CARGO_TARGET_DIR: "host" },
      { cargoTargetDir: cache },
    );
    expect(env["CARGO_TARGET_DIR"]).toBe(cache);
    expect(env["GH_TOKEN"]).toBeUndefined();
    expect(env["GITHUB_TOKEN"]).toBeUndefined();
    expect(env["GH_CONFIG_DIR"]).toBe(join(dir, "gh-config"));
  });

  test("a hooks.reviewCommand reviewer keeps the operator's whole host environment", async () => {
    const { w, d } = setup();
    github(w);
    writeFileSync(
      join(d.store.root, "config.json"),
      JSON.stringify({ hooks: { reviewCommand: ["my-reviewer", "{sha}"] } }),
    );
    let seen: ExecOptions | undefined;
    w.reviewer = (_argv, options) => {
      seen = options;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect((await review(d, "o/r#9")).verdict).toBe("CLEAR");
    expect(seen?.env).toBeUndefined();
  });
});

describe("the sandbox's node_modules", () => {
  test("a project with node_modules is linked, not copied, and removing the sandbox leaves it intact", async () => {
    const { w, d } = setup();
    const project = join(d.store.root, "project");
    mkdirSync(join(project, "node_modules"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "demo" }));
    writeFileSync(join(project, "node_modules", "marker.txt"), "x");

    const sandbox = await reviewSandbox(d, {
      repo: "o/r",
      number: 9,
      sha: head,
      pr: "t",
      diff: "d",
      projectDir: project,
    });
    const link = join(sandbox.dir, "repo", "node_modules");
    expect(sandbox.nodeModules).toBe("linked");
    expect(readdirSync(link)).toEqual(["marker.txt"]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    removeReviewSandbox(sandbox.dir);
    expect(existsSync(sandbox.dir)).toBe(false);
    expect(existsSync(join(project, "node_modules", "marker.txt"))).toBe(true);
    expect(w.calls.filter((c) => c.cmd === "git")).toHaveLength(3);
  });

  test("a lane worktree without node_modules links the main checkout's, which a lane never installs into", async () => {
    const { d } = setup();
    const main = join(d.store.root, "main");
    const lane = join(d.store.root, "worktrees", "lane");
    const gitdir = join(main, ".git", "worktrees", "lane");
    mkdirSync(join(main, "node_modules"), { recursive: true });
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(main, "node_modules", "marker.txt"), "x");
    writeFileSync(join(main, "package.json"), JSON.stringify({ name: "demo" }));
    mkdirSync(lane, { recursive: true });
    writeFileSync(join(lane, "package.json"), JSON.stringify({ name: "demo" }));
    writeFileSync(join(lane, ".git"), `gitdir: ${gitdir}\n`);

    const sandbox = await reviewSandbox(d, {
      repo: "o/r",
      number: 9,
      sha: head,
      pr: "t",
      diff: "d",
      projectDir: lane,
    });
    const link = join(sandbox.dir, "repo", "node_modules");
    expect(sandbox.nodeModules).toBe("linked");
    expect(sandbox.nodeModulesFrom).toBe(main);
    expect(readdirSync(link)).toEqual(["marker.txt"]);

    removeReviewSandbox(sandbox.dir);
    expect(existsSync(join(main, "node_modules", "marker.txt"))).toBe(true);
  });

  test("a project without node_modules is reported, never linked", async () => {
    const { d } = setup();
    const project = join(d.store.root, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "demo" }));
    const sandbox = await reviewSandbox(d, {
      repo: "o/r",
      number: 9,
      sha: head,
      pr: "t",
      diff: "d",
      projectDir: project,
    });
    expect(sandbox.nodeModules).toBe("absent");
    expect(existsSync(join(sandbox.dir, "repo", "node_modules"))).toBe(false);
    removeReviewSandbox(sandbox.dir);
  });
});
