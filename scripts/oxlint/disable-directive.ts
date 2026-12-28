// Read real comments from Bun's parser: directive-like strings and templates are not suppressions.
const DIRECTIVE = /^[\s*]*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?:\s|$)([\s\S]*)$/;
const NAMES_A_RULE = /\b(?:no-fixed-sleep|no-flake-masking|no-module-mock|disable-directive)\b/;

type Context = {
  readonly sourceCode: { getAllComments(): readonly { value: string; loc: unknown }[] };
  report(problem: { loc: unknown; messageId: string }): void;
};

export default {
  meta: {
    type: "problem",
    messages: { disabled: "Do not disable the ratcheted testing rules." },
  },
  create(context: Context) {
    return {
      Program() {
        for (const { value, loc } of context.sourceCode.getAllComments()) {
          const rest = DIRECTIVE.exec(value)?.[1];
          if (rest === undefined) continue;
          const list = rest.split("--")[0]?.trim() ?? "";
          if (list === "" || NAMES_A_RULE.test(list)) context.report({ loc, messageId: "disabled" });
        }
      },
    };
  },
};
