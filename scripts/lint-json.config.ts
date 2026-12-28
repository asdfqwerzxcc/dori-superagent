// JSON needs a language declaration, not the JS/TS parser. Bun resolves this plugin name
// to its built-in JSON rules; no external plugin, parser or linter is loaded.
export default [
  { ignores: ["**/fixtures/**", "skills/pstack/**", "tools/pair-socket/**"] },
  {
    files: ["**/*.json", "**/*.jsonc"],
    plugins: { json: { meta: { name: "@eslint/json" } } },
    language: "json/jsonc",
    rules: { "json/no-duplicate-keys": "error" },
  },
];
