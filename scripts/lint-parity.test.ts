import { expect, test } from "bun:test";
import { join } from "node:path";

// Run the shipped configs, not a rule list supplied by the test. Stdin keeps bad code out of the tree.
function lint(filename: string, source: string, ...options: string[]) {
  const result = Bun.spawnSync(
    [process.execPath, "lint", "--no-script", ...options, "--format", "json", "--stdin", "--stdin-filename", filename],
    { cwd: join(import.meta.dir, ".."), stdin: Buffer.from(source), windowsHide: true },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(1);
  return result.stdout.toString();
}

test("Bun rejects unused imports and locals, explicit any, value imports for types and unhandled promises", () => {
  const output = lint(
    "skills/dori-mode/scripts/src/probe.ts",
    `import { readFile as _unused, writeFile, Stats, stat as _used } from "node:fs";
     export function bad(a: any, s: Stats) { const unused = 0; return [a, s, _used]; }
     Promise.resolve(1);`,
    "--type-aware",
  );
  const report: { diagnostics: { code: string; severity: string }[]; number_of_files: number } = JSON.parse(output);
  expect(report.number_of_files).toBe(1);
  const errors = report.diagnostics.filter(({ severity }) => severity === "error").map(({ code }) => code);
  expect(errors.sort()).toEqual([
    "dori(no-unused-import)",
    "eslint(no-unused-vars)",
    "eslint(no-unused-vars)",
    "typescript(consistent-type-imports)",
    "typescript(no-explicit-any)",
    "typescript(no-floating-promises)",
  ]);
});

test("Bun rejects duplicate JSON keys even when one is escaped", () => {
  const output = lint("scripts/probe.json", '{"a":1,"\\u0061":2}', "-c", "scripts/lint-json.config.ts");
  const report: { messages: { ruleId: string; severity: number }[] }[] = JSON.parse(output);
  expect(report[0]?.messages).toContainEqual(
    expect.objectContaining({ ruleId: "json/no-duplicate-keys", severity: 2 }),
  );
});
