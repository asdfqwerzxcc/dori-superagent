import { describe, expect, test } from "bun:test";
import { realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { spawnExec, ToolError } from "../src/runtime/exec.ts";
import { groupId } from "../src/runtime/group.ts";
import { tempDir } from "./temp-registry.ts";

describe("groupId", () => {
  test("is 8 lowercase hex chars and stable for one store root", () => {
    const id = groupId("/some/dori/home");
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(groupId("/some/dori/home")).toBe(id);
  });

  test("hashes the resolved path: relative and trailing-slash spellings agree, other roots differ", () => {
    expect(groupId("/some/dori/home/")).toBe(groupId("/some/dori/home"));
    expect(groupId("/some/dori/./home")).toBe(groupId("/some/dori/home"));
    expect(groupId(".")).toBe(groupId(process.cwd()));
    expect(groupId("/other/home")).not.toBe(groupId("/some/dori/home"));
  });

  test("a symlinked store root shares the target's group", () => {
    const dir = tempDir("dori-group-");
    // A junction needs no symlink privilege on Windows; both resolve through realpath to the same root.
    const link = join(tempDir("dori-group-link-"), "link");
    symlinkSync(dir, link, process.platform === "win32" ? "junction" : undefined);
    expect(groupId(link)).toBe(groupId(dir));
  });
});

describe("exec", () => {
  test("ToolError names the tool, argv, exit code and the tool's own reason", () => {
    const err = new ToolError(["get", "t7"], { code: 3, stdout: "out", stderr: " not found \n" }, "hc");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("hc get t7 failed (3): not found");
    expect(err.argv).toEqual(["get", "t7"]);
    expect(err.result.code).toBe(3);
    expect(new ToolError(["x"], { code: 1, stdout: "from stdout", stderr: "" }, "herdr").message).toBe(
      "herdr x failed (1): from stdout",
    );
  });

  test("spawnExec returns code, stdout and stderr of a real process", async () => {
    const r = await spawnExec(process.execPath, [
      "-e",
      "process.stdout.write('out'); process.stderr.write('err'); process.exit(4)",
    ]);
    expect(r).toEqual({ code: 4, stdout: "out", stderr: "err" });
  });

  test("spawnExec feeds a large stdin over a pipe, not argv", async () => {
    const text = "x".repeat(40_000);
    const r = await spawnExec(
      process.execPath,
      ["-e", "let n=0; for await (const c of process.stdin) n+=c.length; console.log(String(n))"],
      { stdin: text },
    );
    expect(r).toEqual({ code: 0, stdout: "40000\n", stderr: "" });
  });

  test("spawnExec runs the process in the given cwd", async () => {
    const dir = realpathSync(tempDir("dori-exec-cwd-"));
    const r = await spawnExec(process.execPath, ["-e", "process.stdout.write(process.cwd())"], { cwd: dir });
    expect(r.stdout.trim().toLowerCase()).toBe(dir.toLowerCase());
  });
});
