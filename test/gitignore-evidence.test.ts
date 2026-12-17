import { beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnExec } from "../src/runtime/exec.ts";
import { tempDir } from "./temp-registry.ts";

const ROOT = resolve(import.meta.dir, "..");
const dir = tempDir("dori-evidence-ignore-");

const git = (...args: string[]) => spawnExec("git", ["-C", dir, ...args]);

beforeAll(async () => {
  await git("init", "-q", "-b", "main");
  copyFileSync(join(ROOT, ".gitignore"), join(dir, ".gitignore"));
});

describe("evidence paths in the repository", () => {
  test("docs/evidence is not ignored while other evidence directories stay ignored", async () => {
    const docs = await git("check-ignore", "docs/evidence/x.txt");
    expect(docs.code).toBe(1);
    expect(docs.stdout).toBe("");
    for (const path of [".dori/evidence/x.txt", "evidence/x.txt"]) {
      const other = await git("check-ignore", path);
      expect(other.code).toBe(0);
      expect(other.stdout.trim()).toBe(path);
    }
  });

  test("a docs/evidence file stages without git add -f", async () => {
    mkdirSync(join(dir, "docs/evidence"), { recursive: true });
    writeFileSync(join(dir, "docs/evidence/lane.txt"), "evidence\n");
    const add = await git("add", "docs/evidence/lane.txt");
    expect(add.code).toBe(0);
    const staged = await git("ls-files", "--error-unmatch", "docs/evidence/lane.txt");
    expect(staged.code).toBe(0);
  });
});
