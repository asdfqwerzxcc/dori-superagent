// `bun run prune:temp` stays the entry point CI and operators already use; the sweep itself and its CLI live in src/.
import { parse } from "../src/cli-args.ts";
import { runTestTmp } from "../src/cli-test-tmp.ts";

const a = parse(["test-tmp", "prune", ...process.argv.slice(2)]);
process.exit(runTestTmp(a, a.pos[1]));
