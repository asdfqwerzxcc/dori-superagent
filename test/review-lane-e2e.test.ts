import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnExec } from "../src/runtime/exec.ts";
import { tempDir } from "./temp-registry.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const root = tempDir("dori-review-lane-e2e-");
const repo = join(root, "repo");
const wt = join(root, "wt");
const home = join(root, "home");
const brief = join(home, "briefs", "demo.md");
const modeFile = join(root, "mode.txt");
let base = "";
let tip = "";

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const r = await spawnExec("git", ["-C", cwd, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
};

beforeAll(async () => {
  mkdirSync(join(home, "lanes"), { recursive: true });
  mkdirSync(join(home, "briefs"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.email", "e2e@test.local");
  await git(repo, "config", "user.name", "e2e test");
  writeFileSync(join(repo, "a.txt"), "base\n");
  await git(repo, "add", "a.txt");
  await git(repo, "commit", "-qm", "base");
  await git(repo, "worktree", "add", "-q", "-b", "lane/demo", wt, "HEAD");
  writeFileSync(join(wt, "b.txt"), "change\n");
  await git(wt, "add", "b.txt");
  await git(wt, "commit", "-qm", "change");
  base = await git(repo, "rev-parse", "main");
  tip = await git(wt, "rev-parse", "HEAD");
  writeFileSync(brief, "# Demo lane\nGoal: prove one-command lane review.\nPlacement: none\n");
  writeFileSync(
    join(home, "lanes", "demo.json"),
    JSON.stringify({
      key: "demo",
      sessionRef: { runtime: "herdr", id: "w1:p9" },
      paneId: "w1:p9",
      tabId: "",
      brief,
      cwd: repo,
      worktree: wt,
      repo,
      baseSha: base,
      tipSha: tip,
      status: "ready",
      createdAt: 1,
      lastActivityAt: 1,
      nudges: 0,
      log: [],
    }),
  );
  const script = join(root, "reviewer.ts");
  writeFileSync(
    script,
    `const [key, checkout, head, start, diffPath, modePath] = Bun.argv.slice(2);
const mode = (await Bun.file(modePath!).text()).trim();
const git = (args: string[]) => Bun.spawnSync(["git", "-C", checkout!, ...args], { stdout: "pipe", stderr: "pipe" });
if (mode === "stale") {
  await Bun.write(checkout + "/moved.txt", "moved while reviewing\\n");
  git(["add", "moved.txt"]);
  if (git(["commit", "-qm", "moved while reviewing"]).exitCode !== 0) process.exit(2);
  console.log("hook moved the lane tip while reviewing");
  console.log("VERDICT: CLEAR");
} else {
  console.log("hook checked " + key + " " + start!.slice(0, 12) + ".." + head!.slice(0, 12) + " at " + diffPath);
  console.log("VERDICT: CLEAR");
}
`,
  );
  writeFileSync(modeFile, "clear\n");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      hooks: {
        reviewCommand: [process.execPath, script, "{key}", "{checkout}", "{tip}", "{base}", "{diffPath}", modeFile],
      },
    }),
  );
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const cliRun = async (args: readonly string[]): Promise<{ code: number; out: string; err: string }> => {
  const proc = Bun.spawn([process.execPath, cli, ...args], {
    env: { ...process.env, DORI_HOME: home, DORI_TELEMETRY: "0" },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
};

describe("real CLI lane review with a hook executor", () => {
  test("one command runs the hook reviewer and writes the lane receipt itself", async () => {
    writeFileSync(modeFile, "clear\n");
    const r = await cliRun(["review", "demo"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`REVIEW demo tip=${tip} self-check passed`);
    const receipt = JSON.parse(readFileSync(join(home, "receipts", `lane_demo@${tip}.json`), "utf8"));
    expect(receipt).toMatchObject({ lane: "demo", verdict: "CLEAR", base, tip, reviewedTip: tip, reviewer: "hook" });
    expect(receipt.patchId).toMatch(/^[0-9a-f]{40}$/);
    expect(receipt.contentId).toMatch(/^[0-9a-f]{40}$/);
    expect(receipt.summary).toContain("hook checked demo");
    expect(existsSync(join(home, "lane-reviews", `lane_demo@${tip}.diff`))).toBe(true);
  });

  test("a lane moved during the hook review is refused as stale and writes no receipt", async () => {
    writeFileSync(modeFile, "stale\n");
    const r = await cliRun(["review", "demo"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("moved during review");
    expect(r.err).toContain("no receipt written");
    expect(readdirSync(join(home, "receipts")).filter((name) => name.endsWith(".json"))).toEqual([]);
    const done = await cliRun(["done", "demo"]);
    expect(done.code).not.toBe(0);
    expect(done.err).toContain("has no review receipt");
  });
});
