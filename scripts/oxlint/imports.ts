// Bun's no-unused-vars treats local bindings and imports alike. The underscore convention
// for discarded bindings (e.g. object rest) must not exempt unused imports.
type Binding = { name: string; references: readonly unknown[]; identifiers: readonly unknown[] };
type Context = {
  sourceCode: { getDeclaredVariables(node: unknown): readonly Binding[] };
  report(problem: { node: unknown; message: string }): void;
};

export default {
  meta: { name: "dori" },
  rules: {
    "no-unused-import": {
      meta: { type: "problem" },
      create(context: Context) {
        return {
          ImportDeclaration(node: unknown) {
            for (const binding of context.sourceCode.getDeclaredVariables(node)) {
              if (binding.name.startsWith("_") && binding.references.length === 0) {
                context.report({ node: binding.identifiers[0], message: `Unused import '${binding.name}'.` });
              }
            }
          },
        };
      },
    },
  },
};
