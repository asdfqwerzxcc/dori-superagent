import { describe, expect, test } from "bun:test";
import { conventionTests, importsOf, isSourceChange, selectTests, specifierTargets } from "../src/tests-from-diff.ts";

const repoOf = (files: Record<string, string>) => {
  const paths = Object.keys(files);
  return {
    tests: paths.filter((file) => file.startsWith("test/") && file.endsWith(".test.ts")).sort(),
    sources: paths.filter((file) => file.startsWith("src/") && file.endsWith(".ts")).sort(),
    read: (file: string): string | undefined => files[file],
  };
};

const convention = repoOf({
  "src/convention.ts": "export const x = 1;\n",
  "test/convention.test.ts": 'import { x } from "../src/convention.ts";\n',
  "src/family.ts": "export const y = 1;\n",
  "test/family-metric.test.ts": "",
  "src/area/index.ts": "export const z = 1;\n",
  "test/area.test.ts": "",
  "test/area-extra.test.ts": "",
});

const imports = repoOf({
  "src/importer.ts": "export const x = 1;\n",
  "test/uses-importer.test.ts": 'import { x } from "../src/importer";\n',
  "test/dyn-importer.test.ts": 'const m = await import("../src/importer.ts");\n',
  "test/side-importer.test.ts": 'import "../src/importer.ts";\n',
  "test/unrelated.test.ts": 'import { t } from "bun:test";\n',
});

const twoHop = repoOf({
  "src/hop.ts": "export const h = 1;\n",
  "src/mid.ts": 'import { h } from "./hop.ts";\nexport const m = h;\n',
  "test/wraps-mid.test.ts": 'import { m } from "../src/mid.ts";\n',
  "test/unrelated.test.ts": "",
});

const noTest = repoOf({
  "src/orphan.ts": "export const o = 1;\n",
  "test/notes-orphan.test.ts": "",
  "test/other.test.ts": "",
});

describe("the convention map", () => {
  const tests = ["test/x.test.ts", "test/x-extra.test.ts", "test/area.test.ts", "test/area-extra.test.ts"];

  test("src/x.ts gives test/x.test.ts and test/x-*.test.ts", () => {
    expect(conventionTests("src/x.ts", tests)).toEqual(["test/x.test.ts", "test/x-extra.test.ts"]);
  });

  test("src/x/index.ts gives only test/x.test.ts", () => {
    expect(conventionTests("src/area/index.ts", tests)).toEqual(["test/area.test.ts"]);
  });

  test("a file under bin/ has no convention entry", () => {
    expect(conventionTests("bin/x.ts", tests)).toEqual([]);
  });
});

describe("import scanning", () => {
  test("static, side-effect, dynamic and re-export specifiers are all read", () => {
    const text =
      'import { a } from "../src/a";\n' +
      'import "../src/b.ts";\n' +
      'const c = await import("../src/c.ts");\n' +
      'export * from "../src/d.ts";\n';
    expect(importsOf(text)).toEqual(["../src/a", "../src/b.ts", "../src/c.ts", "../src/d.ts"]);
  });

  test("a specifier resolves from the importer and as a bare src name", () => {
    expect(specifierTargets("test/a.test.ts", "../src/x.ts")).toEqual(["src/x"]);
    expect(specifierTargets("src/y.ts", "./x.ts")).toEqual(["src/x"]);
    expect(specifierTargets("test/a.test.ts", "x")).toEqual(["x", "src/x"]);
  });

  test("only src/ and bin/ TypeScript files are sources", () => {
    expect(isSourceChange("src/x.ts")).toBe(true);
    expect(isSourceChange("bin/x.ts")).toBe(true);
    expect(isSourceChange("src/x.d.ts")).toBe(false);
    expect(isSourceChange("test/x.test.ts")).toBe(false);
    expect(isSourceChange("docs/x.md")).toBe(false);
    expect(isSourceChange("config/repos.json")).toBe(false);
  });
});

describe("selection fixtures", () => {
  test("a convention pair is found by name alone", () => {
    expect(selectTests(["src/convention.ts"], convention).selected).toEqual([
      { file: "test/convention.test.ts", via: "convention", from: "src/convention.ts" },
    ]);
  });

  test("a hyphen glob picks test/x-*.test.ts, and index.ts does not", () => {
    expect(selectTests(["src/family.ts"], convention).selected.map((entry) => entry.file)).toEqual([
      "test/family-metric.test.ts",
    ]);
    expect(selectTests(["src/area/index.ts"], convention).selected.map((entry) => entry.file)).toEqual([
      "test/area.test.ts",
    ]);
  });

  test("an import pair is found through static, dynamic and side-effect imports", () => {
    const result = selectTests(["src/importer.ts"], imports);
    expect(result.selected).toEqual([
      { file: "test/dyn-importer.test.ts", via: "import", from: "src/importer.ts" },
      { file: "test/side-importer.test.ts", via: "import", from: "src/importer.ts" },
      { file: "test/uses-importer.test.ts", via: "import", from: "src/importer.ts" },
    ]);
    expect(result.unmatched).toEqual([]);
  });

  test("a two-hop pair is one reverse hop, marked indirect", () => {
    expect(selectTests(["src/hop.ts"], twoHop).selected).toEqual([
      { file: "test/wraps-mid.test.ts", via: "indirect", from: "src/hop.ts" },
    ]);
    expect(selectTests(["src/mid.ts"], twoHop).selected).toEqual([
      { file: "test/wraps-mid.test.ts", via: "import", from: "src/mid.ts" },
    ]);
  });

  test("a no-test source stays unmatched and names the closest test", () => {
    const result = selectTests(["src/orphan.ts"], noTest);
    expect(result.selected).toEqual([]);
    expect(result.unmatched).toEqual(["src/orphan.ts"]);
    expect(result.closest).toEqual(["test/notes-orphan.test.ts"]);
  });

  test("a docs-only diff selects nothing at all", () => {
    const result = selectTests(["docs/guide.md", "prompts/lead.md", "config/repos.json", "README.md"], convention);
    expect(result).toEqual({ changed: [], selected: [], unmatched: [], closest: [] });
  });

  test("matched and unmatched changes are reported together", () => {
    const mixed = repoOf({
      "src/hop.ts": "export const h = 1;\n",
      "src/mid.ts": 'import { h } from "./hop.ts";\n',
      "src/orphan.ts": "export const o = 1;\n",
      "test/wraps-mid.test.ts": 'import { m } from "../src/mid.ts";\n',
      "test/notes-orphan.test.ts": "",
    });
    const result = selectTests(["src/hop.ts", "src/orphan.ts"], mixed);
    expect(result.selected.map((entry) => entry.file)).toEqual(["test/wraps-mid.test.ts"]);
    expect(result.unmatched).toEqual(["src/orphan.ts"]);
  });

  test("one test reaching two changed sources leaves neither unmatched", () => {
    const both = repoOf({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 1;\n",
      "test/uses-both.test.ts": 'import { a } from "../src/a.ts";\nimport { b } from "../src/b.ts";\n',
    });
    const result = selectTests(["src/a.ts", "src/b.ts"], both);
    expect(result.selected).toEqual([{ file: "test/uses-both.test.ts", via: "import", from: "src/a.ts" }]);
    expect(result.unmatched).toEqual([]);
  });

  test("a dependent that imports two changed modules reaches both", () => {
    const both = repoOf({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 1;\n",
      "src/mid.ts": 'import { a } from "./a.ts";\nimport { b } from "./b.ts";\n',
      "test/wraps-mid.test.ts": 'import { m } from "../src/mid.ts";\n',
    });
    const result = selectTests(["src/a.ts", "src/b.ts"], both);
    expect(result.selected[0]?.via).toBe("indirect");
    expect(result.unmatched).toEqual([]);
  });
});
