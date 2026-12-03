import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { review } from "../src/gate.ts";
import type { World } from "./fake.ts";
import { setup } from "./harness-setup.ts";

const head = "d".repeat(40);

function github(w: World) {
  w.gh = (argv) => {
    if (argv[1] === "view")
      return { code: 0, stdout: argv.includes("--json") ? JSON.stringify({ headRefOid: head }) : "title: x" };
    return { code: 1, stdout: "" };
  };
}

describe("dori review sandbox", () => {
  test("the built-in reviewer runs read-only in its own throwaway checkout of the exact head, removed afterwards", async () => {
    const { w, d } = setup();
    github(w);
    let seen: { argv: readonly string[]; cwd: string | undefined; diff: string; pr: string } | undefined;
    w.reviewer = (argv) => {
      const cwd = w.calls.at(-1)!.cwd;
      seen = {
        argv,
        cwd,
        diff: cwd ? readFileSync(join(cwd, "pr.diff"), "utf8") : "",
        pr: cwd ? readFileSync(join(cwd, "pr.md"), "utf8") : "",
      };
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    expect((await review(d, "o/r#9")).verdict).toBe("CLEAR");

    const argv = seen!.argv;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
    const cwd = seen!.cwd!;
    expect(cwd.startsWith(join(d.store.root, "review-sandbox"))).toBe(true);
    expect(seen!.diff).toBe("diff --git a/x b/x");
    expect(seen!.pr).toBe("title: x");
    const git = w.calls.filter((c) => c.cmd === "git").map((c) => c.argv.join(" "));
    expect(git).toEqual([
      `init -q ${cwd}/repo`,
      `-c credential.helper= -c credential.helper=!gh auth git-credential -C ${cwd}/repo fetch -q --depth 1 https://github.com/o/r.git ${head}`,
      `-C ${cwd}/repo checkout -q --detach ${head}`,
    ]);
    expect(existsSync(cwd)).toBe(false);
  });

  test("a reviewCommand hook is the operator's own command: no sandbox, no git, no cwd", async () => {
    const { w, d } = setup();
    github(w);
    writeFileSync(
      join(d.store.root, "config.json"),
      JSON.stringify({ hooks: { reviewCommand: ["my-reviewer", "{sha}"] } }),
    );
    expect((await review(d, "o/r#9")).verdict).toBe("CLEAR");
    expect(w.calls.filter((c) => c.cmd === "git")).toEqual([]);
    expect(w.calls.find((c) => c.cmd === "my-reviewer")).toEqual({ cmd: "my-reviewer", argv: [head] });
  });

  test("a head that is not a commit sha is never handed to git", async () => {
    const { w, d } = setup();
    w.gh = (argv) => ({
      code: 0,
      stdout: argv.includes("--json") ? JSON.stringify({ headRefOid: "--upload-pack=x" }) : "",
    });
    await expect(review(d, "o/r#9")).rejects.toThrow("not a commit sha");
    expect(w.calls.filter((c) => c.cmd === "git")).toEqual([]);
  });

  test("a checkout that fails writes no receipt, never starts the reviewer, and leaves no sandbox behind", async () => {
    const { w, d } = setup();
    github(w);
    w.git = (argv) =>
      argv.includes("fetch") ? { code: 128, stdout: "", stderr: "not our ref" } : { code: 0, stdout: "" };
    let reviewed = false;
    w.reviewer = () => {
      reviewed = true;
      return { code: 0, stdout: "VERDICT: CLEAR" };
    };
    await expect(review(d, "o/r#9")).rejects.toThrow("not our ref");
    expect(reviewed).toBe(false);
    expect(d.store.receipt("o/r#9", head)).toBeUndefined();
    const fetch = w.calls.find((c) => c.cmd === "git" && c.argv.includes("fetch"))!;
    expect(existsSync(String(fetch.argv[1]).replace(/\/repo$/, ""))).toBe(false);
  });
});
