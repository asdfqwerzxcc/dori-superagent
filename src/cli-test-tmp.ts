import { tmpdir } from "node:os";
import { type Args, one, USAGE } from "./cli-args.ts";
import { Refusal } from "./refusal.ts";
import { DEFAULT_AGE_MS, osTempName, parseAge, pruneDir, testTmpRoot } from "./test-tmp.ts";

/** `dori test-tmp prune [--older-than 1d] [--dry-run] [--dir DIR]`: the managed root in one command, then the older
 * runs' leftovers in the OS temp dir. `--dir` names a scratch in place of the real OS temp dir. */
export function runTestTmp(a: Args, sub: string | undefined): number {
  if (sub !== "prune") throw new Refusal(`unknown test-tmp command ${sub ?? ""}\n\n${USAGE}`);
  const span = one(a, "older-than");
  const olderThanMs = span === undefined ? DEFAULT_AGE_MS : parseAge(span);
  const scratch = one(a, "dir");
  const root = testTmpRoot();
  const osDir = scratch ?? tmpdir();
  const overridden = (process.env["DORI_TEST_TMP"] ?? "").trim() !== "";
  const young = olderThanMs < DEFAULT_AGE_MS;
  // Both roots are shared by every lane on this machine: a window under a day can delete a run started a minute ago,
  // so it is refused unless DORI_TEST_TMP (the root) or --dir (the OS temp dir) names a scratch.
  if (young && !overridden)
    throw new Refusal(
      `refusing --older-than ${span} on ${root}: a window under 24 h can delete a live run's directory; ` +
        `point DORI_TEST_TMP at a scratch root first`,
    );
  if (young && scratch === undefined)
    throw new Refusal(
      `refusing --older-than ${span} on ${osDir}: a window under 24 h can delete a live run's directory; ` +
        `pass --dir to name a scratch directory`,
    );
  const dryRun = a.flags.has("dry-run");
  const word = dryRun ? "would_prune" : "pruned";
  const line = (name: string) => console.log(`${dryRun ? "WOULD PRUNE" : "PRUNED"} ${name}`);
  const managed = pruneDir({ dir: root, olderThanMs, dryRun });
  for (const name of managed.removed) line(`${root}/${name}`);
  console.log(`TEST_TMP_${word}=${managed.removed.length} kept=${managed.kept} root=${root}`);
  const legacy = pruneDir({ dir: osDir, olderThanMs, dryRun, names: osTempName });
  for (const name of legacy.removed) line(`${osDir}/${name}`);
  console.log(`OS_TEMP_${word}=${legacy.removed.length} kept=${legacy.kept} dir=${osDir}`);
  return 0;
}
