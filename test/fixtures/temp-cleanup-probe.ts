import { expect, test } from "bun:test";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { setup } from "../harness-setup.ts";
import { tempRunDir } from "../temp-registry.ts";

// Run by test/temp-cleanup.test.ts in its own bun process, never by the suite (this name has no .test), so the
// cleanup is observed from outside: the child runs under the same preload and the same setup() the suite uses.

const log = (line: string): void => appendFileSync(process.env["TEMP_PROBE_LOG"]!, `${line}\n`);
writeFileSync(`${process.env["TEMP_PROBE_LOG"]}.run`, tempRunDir());
let first = "";
let thrown = "";

test("a world's store is visible inside its test", () => {
  const { d } = setup();
  first = d.store.root;
  log(`opened ${existsSync(first)}`);
  expect(existsSync(first)).toBe(true);
});

test("the next test sees no store from the previous one", () => {
  const seen = existsSync(first);
  log(`next-test-sees ${seen}`);
  expect(seen).toBe(false);
});

if (process.env["TEMP_PROBE_MODE"] === "throws") {
  test("a test that opens a world and then throws", () => {
    const { d } = setup();
    thrown = d.store.root;
    log(`throws-opened ${existsSync(thrown)}`);
    throw new Error("intentional: the parent proves this store is still removed");
  });

  test("the test after the throwing one sees no store", () => {
    const seen = existsSync(thrown);
    log(`after-throw-sees ${seen}`);
    expect(seen).toBe(false);
  });
}
