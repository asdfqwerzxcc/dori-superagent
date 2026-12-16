import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasEnabledFormatOnMutation } from "../src/omo-jsonc.ts";
import { ensureNoMutationFormat, omoProjectConfigPath } from "../src/omo-workspace.ts";
import { Refusal } from "../src/refusal.ts";
import { tempDir } from "./temp-registry.ts";

const configOf = (root: string, name = "omo.json"): Record<string, unknown> =>
  JSON.parse(readFileSync(join(root, ".omo", name), "utf8")) as Record<string, unknown>;

const writeConfig = (root: string, name: string, text: string): string => {
  mkdirSync(join(root, ".omo"), { recursive: true });
  const path = join(root, ".omo", name);
  writeFileSync(path, text);
  return path;
};

describe("omo config JSONC edits", () => {
  test("creates the project config with formatOnMutation off and stays idempotent", () => {
    const root = tempDir("omo-json-");
    expect(omoProjectConfigPath(root)).toBe(join(root, ".omo", "omo.json"));
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(configOf(root)).toEqual({ formatOnMutation: { mode: "off" } });
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("merges into an existing JSON config, keeping other keys and formatOnMutation options", () => {
    const root = tempDir("omo-json-");
    writeConfig(
      root,
      "omo.json",
      JSON.stringify({
        categories: { quick: { model: "fast" } },
        formatOnMutation: { mode: "best-effort", languages: { python: false }, timeoutMs: 5000 },
      }),
    );
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(configOf(root)).toEqual({
      categories: { quick: { model: "fast" } },
      formatOnMutation: { mode: "off", languages: { python: false }, timeoutMs: 5000 },
    });
  });

  test("reads and updates BOM jsonc with comments and trailing commas, preserving them", () => {
    const root = tempDir("omo-json-");
    const jsonc = writeConfig(
      root,
      "omo.jsonc",
      '\uFEFF// OMO configuration\r\n{\r\n  // keep me\r\n  "categories": { "quick": { "model": "fast", }, },\r\n' +
        '  "formatOnMutation": {\r\n    "mode": "best-effort", // tune\r\n    "languages": { "python": false, },\r\n  },\r\n}\r\n',
    );
    expect(ensureNoMutationFormat(root)).toBe(true);
    const text = readFileSync(jsonc, "utf8");
    expect(text.startsWith("\uFEFF// OMO configuration\r\n")).toBe(true);
    expect(text).toContain("// keep me");
    expect(text).toContain("// tune");
    expect(text).toContain('"mode": "off"');
    expect(text).not.toContain("best-effort");
    expect(text).toContain('"python": false');
    expect(text).toContain('"quick": { "model": "fast", }');
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("inserts formatOnMutation into a commented jsonc without one", () => {
    const root = tempDir("omo-json-");
    const jsonc = writeConfig(
      root,
      "omo.jsonc",
      '{\n  // header\n  "categories": { "quick": { "model": "fast" }, },\n}\n',
    );
    expect(ensureNoMutationFormat(root)).toBe(true);
    const text = readFileSync(jsonc, "utf8");
    expect(text).toContain("// header");
    expect(text).toContain('"formatOnMutation": { "mode": "off" }');
    expect(text).toContain('"categories": { "quick": { "model": "fast" }, }');
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("handles empty and comment-only configs like omo, preserving the comments", () => {
    for (const source of ["", "// only comment", "\uFEFF/* block comment */"]) {
      const root = tempDir("omo-json-");
      const path = writeConfig(root, "omo.jsonc", source);
      expect(ensureNoMutationFormat(root)).toBe(true);
      const text = readFileSync(path, "utf8");
      expect(text).toContain('"formatOnMutation": { "mode": "off" }');
      if (source.includes("//")) expect(text).toContain("// only comment");
      if (source.includes("/*")) expect(text).toContain("/* block comment */");
      if (source.startsWith("\uFEFF")) expect(text.startsWith("\uFEFF")).toBe(true);
      expect(ensureNoMutationFormat(root)).toBe(false);
    }
  });

  test("disables formatOnMutation in [senpi]/[native] sections and named profiles", () => {
    const root = tempDir("omo-json-");
    const path = writeConfig(
      root,
      "omo.jsonc",
      "// keep\n{\n" +
        '  "formatOnMutation": { "mode": "off" },\n  "other": true,\n' +
        '  "[senpi]": { "formatOnMutation": { "mode": "best-effort", "languages": { "python": false } } },\n' +
        '  "[native]": { "formatOnMutation": { "mode": "required" } },\n' +
        '  "profiles": {\n' +
        '    "alt": { "formatOnMutation": { "mode": "best-effort" }, "[senpi]": { "formatOnMutation": { "mode": "required" } } },\n' +
        '    "plain": { "categories": { "quick": { "model": "fast" } } }\n  }\n}\n',
    );
    expect(hasEnabledFormatOnMutation(readFileSync(path, "utf8"))).toBe(true);
    expect(ensureNoMutationFormat(root)).toBe(true);
    const text = readFileSync(path, "utf8");
    expect(text).toContain("// keep");
    expect(text).not.toContain("best-effort");
    expect(text).not.toContain("required");
    expect(text).toContain('"other": true');
    expect(text).toContain('"plain": { "categories": { "quick": { "model": "fast" } } }');
    expect(hasEnabledFormatOnMutation(text)).toBe(false);
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("inserts mode into an existing formatOnMutation object missing mode", () => {
    const root = tempDir("omo-json-");
    const path = writeConfig(
      root,
      "omo.jsonc",
      '{\n  "formatOnMutation": { "languages": { "python": false } },\n' +
        '  "[senpi]": { "formatOnMutation": { "languages": { "go": false } } }\n}\n',
    );
    expect(hasEnabledFormatOnMutation('{"formatOnMutation":{"languages":{"python":false}}}')).toBe(true);
    expect(hasEnabledFormatOnMutation('{"formatOnMutation":{}}')).toBe(true);
    expect(hasEnabledFormatOnMutation('{"formatOnMutation":{"mode":"off"}}')).toBe(false);
    expect(
      hasEnabledFormatOnMutation(
        '{"formatOnMutation":{"mode":"off"},"[senpi]":{"formatOnMutation":{"languages":{"python":false}}}}',
      ),
    ).toBe(false);
    expect(
      hasEnabledFormatOnMutation(
        '{"formatOnMutation":{"mode":"off"},"[senpi]":{"formatOnMutation":{"mode":"best-effort"}}}',
      ),
    ).toBe(true);
    expect(
      hasEnabledFormatOnMutation(
        '{"formatOnMutation":{"mode":"off"},"profiles":{"alt":{"formatOnMutation":{"languages":{}}}}}',
        { OMO_PROFILE: "alt" },
      ),
    ).toBe(false);
    expect(
      hasEnabledFormatOnMutation(
        '{"formatOnMutation":{"mode":"off"},"profiles":{"alt":{"formatOnMutation":{"mode":"best-effort"}}}}',
        { OMO_PROFILE: "alt" },
      ),
    ).toBe(true);
    expect(hasEnabledFormatOnMutation(readFileSync(path, "utf8"))).toBe(true);
    expect(ensureNoMutationFormat(root)).toBe(true);
    const text = readFileSync(path, "utf8");
    expect(text.match(/"mode": "off"/g)?.length).toBe(2);
    expect(text).toContain('"python": false');
    expect(text).toContain('"go": false');
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("replaces a non-object formatOnMutation value with an off object", () => {
    const root = tempDir("omo-json-");
    const path = writeConfig(
      root,
      "omo.jsonc",
      '{"formatOnMutation":"best-effort","[native]":{"formatOnMutation":null}}',
    );
    expect(ensureNoMutationFormat(root)).toBe(true);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("best-effort");
    expect(text).not.toContain("null");
    expect(text.match(/"mode": "off"/g)?.length).toBe(2);
    expect(text.split('"formatOnMutation"').length - 1).toBe(2);
    expect(ensureNoMutationFormat(root)).toBe(false);
  });

  test("preserves the existing mode and leaves no temporary files behind", () => {
    const root = tempDir("omo-json-");
    mkdirSync(join(root, ".omo"), { recursive: true });
    const path = join(root, ".omo", "omo.json");
    writeFileSync(path, '{"formatOnMutation":{"mode":"best-effort"}}');
    if (process.platform !== "win32") chmodSync(path, 0o600);
    const before = statSync(path).mode & 0o7777;
    expect(ensureNoMutationFormat(root)).toBe(true);
    expect(statSync(path).mode & 0o7777).toBe(before);
    expect(readdirSync(join(root, ".omo"))).toEqual(["omo.json"]);
  });

  test("leaves the original intact and removes the temp file when chmod or rename fails", () => {
    const root = tempDir("omo-json-");
    const path = writeConfig(root, "omo.json", '{"formatOnMutation":{"mode":"best-effort"}}');
    const before = readFileSync(path, "utf8");
    expect(
      ensureNoMutationFormat(root, {
        chmod: () => {
          throw new Error("chmod denied");
        },
      }),
    ).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(join(root, ".omo"))).toEqual(["omo.json"]);
    const renameFails = () => {
      throw new Error("rename denied");
    };
    expect(() => ensureNoMutationFormat(root, { rename: renameFails })).toThrow(Refusal);
    expect(() => ensureNoMutationFormat(root, { rename: renameFails })).toThrow("rename denied");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(join(root, ".omo"))).toEqual(["omo.json"]);
  });

  test("hardens new-config creation with exclusive temp files and injected failures", () => {
    const root = tempDir("omo-json-");
    const renameFails = () => {
      throw new Error("rename denied");
    };
    expect(() => ensureNoMutationFormat(root, { rename: renameFails })).toThrow(Refusal);
    expect(() => ensureNoMutationFormat(root, { rename: renameFails })).toThrow("rename denied");
    expect(existsSync(join(root, ".omo", "omo.json"))).toBe(false);
    if (existsSync(join(root, ".omo"))) expect(readdirSync(join(root, ".omo"))).toEqual([]);
    expect(
      ensureNoMutationFormat(root, {
        chmod: () => {
          throw new Error("chmod denied");
        },
      }),
    ).toBe(false);
    expect(existsSync(join(root, ".omo", "omo.json"))).toBe(false);
  });

  test("refuses an unparsable config with its path", () => {
    const broken = tempDir("omo-json-");
    mkdirSync(join(broken, ".omo"), { recursive: true });
    writeFileSync(join(broken, ".omo", "omo.jsonc"), "{ not json");
    expect(() => ensureNoMutationFormat(broken)).toThrow(Refusal);
    expect(() => ensureNoMutationFormat(broken)).toThrow(join(broken, ".omo", "omo.jsonc"));
    expect(existsSync(join(broken, ".omo", "omo.json"))).toBe(false);
  });
});
