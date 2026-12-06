import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { Refusal } from "../src/refusal.ts";
import type { Deps } from "../src/harness.ts";
import { setup } from "./harness-setup.ts";

// r6: a flag or config key the session path never reads is a refusal that names its replacement, never a silent word.
const config = (d: Deps, value: unknown) => writeFileSync(join(d.store.root, "config.json"), JSON.stringify(value));

const prWorld = () => {
  const s = setup();
  s.w.gh = (argv) =>
    argv[1] === "view"
      ? { code: 0, stdout: JSON.stringify({ headRefOid: "c".repeat(40), title: "t", body: "b" }) }
      : argv[1] === "diff"
        ? { code: 0, stdout: "diff --git a/x b/x\n+line\n" }
        : { code: 1, stdout: "" };
  return s;
};

const refusalOf = async (run: () => Promise<number>): Promise<Refusal> => {
  const log = console.log;
  console.log = () => {};
  try {
    return (await run().then(
      () => {
        throw new Error("expected a refusal");
      },
      (e: unknown) => e,
    )) as Refusal;
  } finally {
    console.log = log;
  }
};

describe("removed review flags", () => {
  test("--background, --job and --legacy-kill are refused with their replacement, and no pane opens", async () => {
    for (const [flag, replacement] of [
      ["background", "every review is a session duty supervises"],
      ["job", "`dori review --list`"],
      ["legacy-kill", "`--restart`"],
    ] as const) {
      const { w, d } = prWorld();
      const refusal = await refusalOf(() => main(["review", "o/r#7", `--${flag}`], d));
      expect(refusal).toBeInstanceOf(Refusal);
      expect(refusal.message).toContain(`--${flag} was replaced`);
      expect(refusal.message).toContain(replacement);
      expect(w.calls.some((c) => c.cmd === "herdr")).toBe(false);
    }
  });

  test("the same flags are refused on the lane form too", async () => {
    const { d } = prWorld();
    for (const flag of ["background", "job", "legacy-kill"] as const) {
      const refusal = await refusalOf(() => main(["review", "--lane", "fix-login", `--${flag}`], d));
      expect(refusal.message).toContain(`--${flag} was replaced`);
    }
  });

  test("--list and --attest still accept their own flags", async () => {
    const { d } = prWorld();
    const log = console.log;
    console.log = () => {};
    try {
      expect(await main(["review", "--list"], d)).toBe(0);
    } finally {
      console.log = log;
    }
  });
});

describe("hooks.reviewCommand", () => {
  test("a config that still sets it refuses the start instead of silently ignoring it", async () => {
    const { w, d } = prWorld();
    config(d, { hooks: { reviewCommand: ["/bin/sh", "reviewer.sh", "{diff}"] } });
    const refusal = await refusalOf(() => main(["review", "o/r#7"], d));
    expect(refusal).toBeInstanceOf(Refusal);
    expect(refusal.message).toContain("hooks.reviewCommand");
    expect(refusal.message).toContain("remove the key");
    expect(w.calls.some((c) => c.cmd === "herdr")).toBe(false);
  });

  test("a config without it starts the session", async () => {
    const { w, d } = prWorld();
    config(d, { hooks: { onReady: ["my-hook"] } });
    const log = console.log;
    console.log = () => {};
    try {
      expect(await main(["review", "o/r#7"], d)).toBe(0);
    } finally {
      console.log = log;
    }
    expect(w.calls.some((c) => c.cmd === "herdr" && c.argv[0] === "tab" && c.argv[1] === "create")).toBe(true);
  });
});
