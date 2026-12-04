import type { World } from "./fake.ts";

export const DESIGN_ORIGIN = "https://github.com/asdfqwerzxcc/dori-design-system.git";
export const OMO_STATS_ORIGIN = "https://github.com/asdfqwerzxcc/omo-stats.git";
export const DORI_ORIGIN = "https://github.com/sisyphuslabs/dori-superagent.git";

/** fakeGit with a per-path toplevel and origin, so identity is the remote and never a path suffix. */
export function gitAtCwd(w: World, origins: Record<string, string> = {}): void {
  const head = "a".repeat(40);
  const inner = w.git;
  w.git = (argv, stdin) => {
    const cwd = argv[0] === "-C" ? argv[1] : undefined;
    const args = argv[0] === "-C" ? argv.slice(2) : argv;
    if (args[0] === "rev-parse" && args.includes("--show-toplevel")) return { code: 0, stdout: `${cwd}\n` };
    if (args[0] === "rev-parse" && args[1] === "HEAD") return { code: 0, stdout: `${head}\n` };
    if (args[0] === "remote" && args[1] === "get-url") {
      const url = cwd === undefined ? undefined : origins[cwd];
      if (url !== undefined) return { code: 0, stdout: `${url}\n` };
      return { code: 2, stdout: "", stderr: "no such remote" };
    }
    return inner(argv, stdin);
  };
}
