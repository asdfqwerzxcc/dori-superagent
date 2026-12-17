import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

  test("refuses --as when the target lane already exists before touching the source or its brief", async () => {
    const { repo, w, d, brief } = realRepoWorld();
    const a = await startLane(d, "wedge-src", brief, { cwd: repo, group: "w1" });
    const b = await startLane(d, "wedge-dst", brief, { cwd: repo, group: "w1" });
    writeFileSync(join(a.worktree!, "dirty.txt"), "dirty\n");
    const dstBrief = readFileSync(b.brief, "utf8");

    await expect(recoverLane(d, "wedge-src", { as: "wedge-dst" })).rejects.toThrow(/already exists/);

    expect(d.store.lane("wedge-src")!.status).toBe("working");
    expect(w.panes.has(a.paneId)).toBe(true);
    expect(existsSync(a.worktree!)).toBe(true);
    expect(gitIn(a.worktree!, "status", "--porcelain").stdout).toContain("dirty.txt");
    expect(d.store.lane("wedge-dst")!.status).toBe("working");
    expect(readFileSync(b.brief, "utf8")).toBe(dstBrief);
  });

  test("default replacement skips a candidate key whose brief file already exists", async () => {
    const { repo, w, d, brief } = realRepoWorld();
    const old = await startLane(d, "wedge-brief", brief, { cwd: repo, group: "w1" });
    const occupied = d.store.briefPath("wedge-brief-2");
    writeFileSync(occupied, "DO NOT OVERWRITE\n");

    const result = await recoverLane(d, "wedge-brief");

    expect(result.replacement.key).toBe("wedge-brief-3");
    expect(readFileSync(occupied, "utf8")).toBe("DO NOT OVERWRITE\n");
    expect(d.store.lane("wedge-brief")!.status).toBe("dropped");
    expect(w.panes.has(old.paneId)).toBe(false);
  });

  test("refuses --as when only a brief file already exists at the target key", async () => {
    const { repo, w, d, brief } = realRepoWorld();
    const old = await startLane(d, "wedge-as-brief", brief, { cwd: repo, group: "w1" });
    const occupied = d.store.briefPath("taken-brief");
    writeFileSync(occupied, "KEEP\n");

    await expect(recoverLane(d, "wedge-as-brief", { as: "taken-brief" })).rejects.toThrow(/brief file/);

    expect(d.store.lane("wedge-as-brief")!.status).toBe("working");
    expect(w.panes.has(old.paneId)).toBe(true);
    expect(readFileSync(occupied, "utf8")).toBe("KEEP\n");
  });

  test("refuses a remote --on lane before mutating it or starting a replacement", async () => {
    const s = setup();
    const lane = await startLane(s.d, "remote-recover", s.brief, {
      cwd: "/Users/tester/work",
      machine: "macbox",
    });

    await expect(recoverLane(s.d, "remote-recover")).rejects.toThrow(/remote|local/);

    expect(s.d.store.lane("remote-recover")!.status).toBe("working");
    expect(lane.machine).toBe("macbox");
    expect(s.d.store.lane("remote-recover-2")).toBeUndefined();
    expect(existsSync(s.d.store.briefPath("remote-recover-2"))).toBe(false);
  });

  test("refuses an unsupported omo-host lane before mutating it", async () => {
    const s = setup();
    const lane = await startLane(s.d, "omo-recover", s.brief, { group: "w1" });
    const record = s.d.store.lane(lane.key)!;
    s.d.store.saveLane({
      ...record,
      sessionRef: { runtime: "omo-host", id: "0b4e4c2a-6d3a-4e6c-9a7e-1f5a2b3c4d5e" },
    });

    await expect(recoverLane(s.d, "omo-recover")).rejects.toThrow(/runtime|local/);

    expect(s.d.store.lane("omo-recover")!.status).toBe("working");
    expect(s.w.panes.has(lane.paneId)).toBe(true);
  });

  test("a failing pre-commit hook does not block the checkpoint commit", async () => {
    const { repo, d, brief } = realRepoWorld();
    const hooks = join(repo, ".githooks");
    mkdirSync(hooks, { recursive: true });
    const hook = join(hooks, "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho blocked >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    mustGit(repo, "config", "core.hooksPath", hooks);
    const old = await startLane(d, "wedge-hook", brief, { cwd: repo, group: "w1" });
    writeFileSync(join(old.worktree!, "wip.ts"), "const unfinished = 1;\n");

    const result = await recoverLane(d, "wedge-hook");

    expect(result.checkpoint?.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(mustGit(repo, "show", `${result.checkpoint!.sha}:wip.ts`)).toBe("const unfinished = 1;");
    expect(d.store.lane("wedge-hook")!.status).toBe("dropped");
  });

  test("RECOVERED output names ref=none when there is no checkpoint commit", async () => {
    const { repo, w, d, brief } = realRepoWorld();
    const old = await startLane(d, "wedge-none", brief, { cwd: repo, group: "w1" });

    const lines = await runCapture(["recover", "wedge-none"], d);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("RECOVERED wedge-none replacement=wedge-none-2 pane=");
    expect(lines[0]).toContain("checkpoint=none ref=none");
    expect(d.store.lane("wedge-none")!.status).toBe("dropped");
    expect(w.panes.has(old.paneId)).toBe(false);
  });
});
