// The review sandbox's git subcommands, kept apart from the World fake so test/fake.ts stays under the line cap.

/** Where a git subcommand starts, past the global options the trees use: `-c key=value` and `-C <path>`. */
const verbOf = (argv: readonly string[]): string | undefined => {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-c" || arg === "-C") i++;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
};

const SANDBOX_VERBS = new Set(["init", "fetch", "checkout"]);

/** True for the review sandbox's own `git init`, `fetch` and a detached `checkout`; the rest are the world's git. */
export const isSandboxGit = (argv: readonly string[]): boolean => SANDBOX_VERBS.has(verbOf(argv) ?? "");
