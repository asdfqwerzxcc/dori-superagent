import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { checkpointRef, recoverLane } from "../src/lane-recover.ts";
import { startLane } from "../src/lanes.ts";
import { setup } from "./harness-setup.ts";
import { tempDir } from "./temp-registry.ts";

const gitIn = (cwd: string, ...args: string[]): { code: number; stdout: string; stderr: string } => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

const mustGit = (cwd: string, ...args: string[]): string => {
  const r = gitIn(cwd, ...args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
};

function realRepoWorld() {
  const repo = tempDir("dori-recover-repo-");
  mustGit(repo, "init", "-q", "-b", "main");
  mustGit(repo, "config", "user.email", "recover@test.local");
  mustGit(repo, "config", "user.name", "recover test");
  mustGit(repo, "config", "core.longpaths", "true");
  writeFileSync(join(repo, "README.md"), "base\n");
  mustGit(repo, "add", ".");
  mustGit(repo, "commit", "-qm", "base");
  const { w, d, brief } = setup();
  w.git = (argv, stdin) => {
    const r = spawnSync("git", argv, { encoding: "utf8", input: stdin, windowsHide: true });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { repo, w, d, brief };
}

const runCapture = async (argv: readonly string[], d: ReturnType<typeof setup>["d"]): Promise<string[]> => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    expect(await main(argv, d)).toBe(0);
  } finally {
    console.log = log;
  }
  return lines;
};

describe("dori recover: close, drop, preserve checkpoint, start replacement", () => {
  test("commits a dirty worktree as the checkpoint, preserves it through the drop, and starts a brief that merges it", async () => {
    const { repo, w, d, brief } = realRepoWorld();
    const old = await startLane(d, "wedge-dirty", brief, { cwd: repo, group: "w1" });
    writeFileSync(join(old.worktree!, "partial.txt"), "partial work\n");

    const result = await recoverLane(d, "wedge-dirty");
    expect(result.checkpoint).toBeDefined();
    const { sha, ref } = result.checkpoint!;
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(ref).toBe(checkpointRef("wedge-dirty", sha));
    expect(mustGit(repo, "rev-parse", "--verify", `${ref}^{commit}`)).toBe(sha);
    expect(mustGit(repo, "show", `${sha}:partial.txt`)).toBe("partial work");
    expect(mustGit(repo, "log", "-1", "--format=%s", sha)).toContain(
      "wip: wedge-dirty checkpoint before wedge recovery",
    );

    const dropped = d.store.lane("wedge-dirty")!;
    expect(dropped.status).toBe("dropped");
    expect(dropped.log.at(-1)).toMatchObject({ kind: "dropped" });
    expect(dropped.log.at(-1)!.text).toContain("wedge recovery");
    expect(dropped.log.at(-1)!.text).toContain(sha.slice(0, 12));
    expect(w.panes.has(old.paneId)).toBe(false);
    expect(existsSync(old.worktree!)).toBe(false);
    expect(gitIn(repo, "rev-parse", "--verify", "refs/heads/lane/wedge-dirty").code).not.toBe(0);

    const replacement = result.replacement;
    expect(replacement.key).toBe("wedge-dirty-2");
    expect(replacement.status).toBe("working");
    expect(replacement.paneId).not.toBe(old.paneId);
    expect(existsSync(replacement.worktree!)).toBe(true);
    expect(mustGit(replacement.worktree!, "rev-parse", "HEAD")).toBe(mustGit(repo, "rev-parse", "main"));
    expect(gitIn(replacement.worktree!, "cat-file", "-e", `${sha}^{commit}`).code).toBe(0);
    const text = readFileSync(replacement.brief, "utf8");
    expect(text).toContain("Merge the prior checkpoint first");
    expect(text).toContain(`git merge --no-edit ${sha}`);
    expect(text).toContain("only what remains");
    expect(text).toContain("Fix the flaky login test.");
    expect(text).toContain("## Lane rules (added by dori");
  });

  test("keeps an existing clean checkpoint commit intact, verifies it, prints RECOVERED, and the replacement can merge it", async () => {
    const { repo, w, d, brief } = realRepoWorld();
    const old = await startLane(d, "wedge-clean", brief, { cwd: repo, group: "w1" });
    writeFileSync(join(old.worktree!, "done-part.txt"), "already done\n");
    mustGit(old.worktree!, "add", ".");
    mustGit(old.worktree!, "commit", "-qm", "checkpoint: already done part");
    const checkpoint = mustGit(old.worktree!, "rev-parse", "HEAD");
    expect(checkpoint).not.toBe(old.baseSha);

    const lines = await runCapture(["recover", "wedge-clean"], d);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("RECOVERED wedge-clean replacement=wedge-clean-2 pane=");
    expect(lines[0]).toContain(`checkpoint=${checkpoint}`);
    const ref = checkpointRef("wedge-clean", checkpoint);
    expect(lines[0]).toContain(`ref=${ref}`);
    expect(mustGit(repo, "rev-parse", "--verify", `${ref}^{commit}`)).toBe(checkpoint);
    expect(d.store.lane("wedge-clean")!.status).toBe("dropped");
    expect(d.store.lane("wedge-clean")!.log.at(-1)!.text).toContain(`checkpoint ${checkpoint.slice(0, 12)} preserved`);
    expect(d.store.lane("wedge-clean-2")!.status).toBe("working");
    expect(d.store.lane("wedge-clean-2")!.paneId).not.toBe(old.paneId);
    expect(w.panes.has(old.paneId)).toBe(false);

    const replacement = d.store.lane("wedge-clean-2")!;
    const merge = gitIn(replacement.worktree!, "merge", "--no-edit", checkpoint);
    expect(merge.code).toBe(0);
    expect(mustGit(replacement.worktree!, "rev-parse", "HEAD")).toBe(checkpoint);
    expect(readFileSync(join(replacement.worktree!, "done-part.txt"), "utf8").trim()).toBe("already done");
    expect(readFileSync(replacement.brief, "utf8")).toContain(`git merge --no-edit ${checkpoint}`);
  });
});
