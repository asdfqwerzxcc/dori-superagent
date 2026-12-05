import { lstatSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The safety net behind the test registry: a run that crashed, or a site the registry does not own, can leave a
// dori-* or omo-stats-* directory in the OS temp dir. A directory is removed only when BOTH hold: its name starts
// with one of those two prefixes (a name this suite's helpers create, never a stranger's entry) AND its mtime is
// older than the age window. A live test's directory is minutes old, so the default 24 h window never touches it.
export const STALE_MS = 24 * 60 * 60 * 1000;
export const PREFIXES = ["dori-", "omo-stats-"] as const;

export type Sweep = { readonly removed: readonly string[]; readonly kept: number };

export type PruneOptions = {
  readonly dir?: string;
  readonly now?: number;
  readonly staleMs?: number;
  // Lists what would go and removes nothing: the safe way to look at the real temp dir before a sweep.
  readonly dryRun?: boolean;
};

export const pruneTemp = ({
  dir = tmpdir(),
  now = Date.now(),
  staleMs = STALE_MS,
  dryRun = false,
}: PruneOptions = {}): Sweep => {
  const removed: string[] = [];
  let kept = 0;
  for (const name of readdirSync(dir)) {
    if (!PREFIXES.some((p) => name.startsWith(p))) continue;
    const path = join(dir, name);
    let mtimeMs: number;
    try {
      mtimeMs = lstatSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (!(now - mtimeMs >= staleMs)) {
      kept += 1;
      continue;
    }
    if (dryRun) {
      removed.push(name);
      continue;
    }
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
      removed.push(name);
    } catch {
      kept += 1;
    }
  }
  return { removed, kept };
};

export const olderThanMs = (hours: number): number => {
  if (!Number.isFinite(hours) || hours < 0) throw new Error("--older-than needs a number of hours >= 0");
  return hours * 60 * 60 * 1000;
};

// The CLI is the one path a human can drive at the real temp dir. A window under a day would let a typo delete a
// live test's directory, so it is refused unless --dir names the directory the sweep is meant to touch (a scratch).
export const cliInvocation = (
  argv: readonly string[],
  tmp: string = tmpdir(),
): { dir: string; hours: number; dryRun: boolean } => {
  const at = argv.indexOf("--older-than");
  const hours = at < 0 ? 24 : Number(argv[at + 1]);
  const dai = argv.indexOf("--dir");
  const dir = dai < 0 ? tmp : argv[dai + 1];
  if (dir === undefined) throw new Error("--dir needs a directory path");
  const dryRun = argv.includes("--dry-run");
  if (olderThanMs(hours) < STALE_MS && dai < 0) {
    throw new Error(
      `refusing --older-than ${hours} on ${tmp}: a window under 24 h can delete a live test's directory; pass --dir to name a scratch directory`,
    );
  }
  return { dir, hours, dryRun };
};

if (import.meta.main) {
  const { dir, hours, dryRun } = cliInvocation(process.argv);
  const staleMs = olderThanMs(hours);
  const sweep = pruneTemp({ dir, staleMs, dryRun });
  for (const name of sweep.removed) console.log(`${dryRun ? "WOULD PRUNE" : "PRUNED"} ${name}`);
  console.log(
    `TEMP_${dryRun ? "would_prune" : "pruned"}=${sweep.removed.length} kept=${sweep.kept} older_than_ms=${staleMs} dir=${dir}`,
  );
}
