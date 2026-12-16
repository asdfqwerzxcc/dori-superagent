import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeLeadSession } from "../src/lead-session.ts";
import { refText } from "../src/refs.ts";
import type { Exec } from "../src/runtime/exec.ts";
import { defaultUp } from "../src/up-default.ts";
import { href } from "./fake.ts";
import { tempDir } from "./temp-registry.ts";

const setupPointer = (home: string, project: string): void => {
  const dir = join(home, "sessions");
  mkdirSync(dir, { recursive: true });
  const session = join(dir, "lead.jsonl");
  writeFileSync(session, `${JSON.stringify({ type: "session", cwd: project })}\n`);
  const ref = href("w1:p1");
  writeLeadSession(home, ref, session);
  writeFileSync(join(home, "roles.json"), JSON.stringify({ lead: refText(ref) }));
};

const argsOf = (args: readonly string[]): string | undefined => {
  const index = args.indexOf("--cwd");
  return index >= 0 ? args[index + 1] : args.at(-1);
};

test("ensure-up retries once with home when the recorded cwd refuses the omo config", async () => {
  const home = tempDir("up-default-");
  const project = tempDir("up-recorded-");
  const fallback = tempDir("up-fallback-");
  setupPointer(home, project);
  const calls: string[][] = [];
  const run: Exec = async (_cmd, args) => {
    calls.push([...args]);
    if (calls.length === 1)
      return {
        code: 2,
        stdout: "",
        stderr: "dori: omo-senpi formatOnMutation would stay enabled for session cwd ...",
      };
    return { code: 0, stdout: "UP runtime=herdr lead=w1:p2\n", stderr: "" };
  };
  const result = await defaultUp(home, { run, homeDir: fallback });
  expect(result).toEqual({ code: 0, detail: "UP runtime=herdr lead=w1:p2" });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain(project);
  expect(calls[1]).toContain(fallback);
});

test("ensure-up does not retry a non-omo-config refusal", async () => {
  const home = tempDir("up-default-");
  const project = tempDir("up-recorded-");
  setupPointer(home, project);
  const calls: string[][] = [];
  const run: Exec = async (_cmd, args) => {
    calls.push([...args]);
    return { code: 2, stdout: "", stderr: "dori: some other refusal" };
  };
  const result = await defaultUp(home, { run, homeDir: tempDir("up-fallback-") });
  expect(result.code).toBe(2);
  expect(result.detail).toBe("dori: some other refusal");
  expect(calls).toHaveLength(1);
  expect(argsOf(calls[0]!)).toBe(project);
});
