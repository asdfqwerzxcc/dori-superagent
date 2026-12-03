import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";

/** The built-in reviewer's whole tool set: it can read files, but it cannot run git or gh, push or open a PR. */
export const REVIEWER_TOOLS = "read,grep,find,ls";

/**
 * A throwaway directory for one review. It holds `pr.md` (the PR text), `pr.diff`, and `repo/`, the exact head
 * checked out detached with no remote configured. The reviewer gets it as its cwd, so it never works in the caller's
 * checkout. The caller removes the directory.
 */
export async function reviewSandbox(d: Deps, repo: string, number: number, sha: string): Promise<string> {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`refusing to fetch head ${JSON.stringify(sha)}: not a commit sha`);
  const parent = join(d.store.root, "review-sandbox");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, `${repo.replace("/", "__")}_${number}-`));
  const run = async (cmd: string, argv: readonly string[]): Promise<string> => {
    const r = await d.exec(cmd, argv);
    if (r.code !== 0) throw new Error(`${cmd} ${argv.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  };
  try {
    writeFileSync(join(dir, "pr.md"), await run("gh", ["pr", "view", String(number), "--repo", repo]));
    writeFileSync(join(dir, "pr.diff"), await run("gh", ["pr", "diff", String(number), "--repo", repo]));
    const checkout = join(dir, "repo");
    await run("git", ["init", "-q", checkout]);
    // gh's own login and host, so the fetch works wherever the gh calls above did (SSH-set-up gh, GitHub Enterprise).
    const host = process.env["GH_HOST"] || "github.com";
    const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
    await run("git", [...auth, "-C", checkout, "fetch", "-q", "--depth", "1", `https://${host}/${repo}.git`, sha]);
    await run("git", ["-C", checkout, "checkout", "-q", "--detach", sha]);
    return dir;
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
