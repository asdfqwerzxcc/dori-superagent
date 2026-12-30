// The built-in reviewer's working directory: a throwaway checkout of the exact PR head, so a review never runs in the
// caller's checkout. The reviewer gets a shell but no GitHub: its environment loses every token and the gh binary on
// PATH, its gh config is an empty sandbox directory, and the checkout has no remote or usable credential helper.

import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { delimiter, join, resolve } from "node:path";
import type { Deps } from "./harness.ts";
import { registerLiveSandbox, unregisterLiveSandbox } from "./review-sandbox-live.ts";
import { linkNodeModules } from "./review-sandbox-link.ts";
import { recordOrphan } from "./review-sandbox-orphans.ts";
export { sweepReviewSandboxOrphans, unrecordedSandboxes } from "./review-sandbox-orphan-sweep.ts";

/** The built-in reviewer's tool set: it reads, greps and runs read-only verification, but cannot reach GitHub. */
export const REVIEWER_TOOLS = "read,grep,find,ls,bash";

/** A name that can carry a GitHub credential or configure gh; any token by any name is dropped too. */
const gitHubVar = (name: string): boolean => /^gh_|^github|token/i.test(name);

const REVIEW_CACHE_DIR = "review-cache";

/** A readable, collision-free directory name for one repository key; the hash keeps sanitized keys from merging. */
function cacheKeySlug(repoKey: string): string {
  const readable = repoKey
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 48);
  const digest = createHash("sha256").update(repoKey).digest("hex").slice(0, 12);
  return `${readable === "" ? "repo" : readable}-${digest}`;
}

/**
 * The shared Cargo target directory for one repository. It is keyed by the repository, not the sandbox or review, so
 * reviewers of the same repository reuse compiled dependencies; Cargo's own target-dir lock makes concurrent
 * reviewers safe. Sandbox cleanup and orphan sweeps remove only `review-sandbox/`, never this cache.
 */
function reviewCargoTargetDir(root: string, repoKey: string): string {
  return join(root, REVIEW_CACHE_DIR, cacheKeySlug(repoKey), "cargo-target");
}

const cleanEntry = (entry: string): string => resolve(entry.trim().replace(/^"|"$/g, ""));

/** PATH entries that hold a gh binary: the `where gh` step, by scanning so it needs no shell of its own. */
function ghDirs(pathValue: string, exists: (path: string) => boolean): Set<string> {
  const names = process.platform === "win32" ? ["gh.exe", "gh.cmd", "gh.bat", "gh"] : ["gh"];
  const dirs = new Set<string>();
  for (const entry of pathValue.split(delimiter)) {
    if (entry.trim() === "") continue;
    const dir = cleanEntry(entry);
    if (names.some((name) => exists(join(dir, name)))) dirs.add(dir);
  }
  return dirs;
}

export type ReviewerEnvironmentOptions = {
  /** Shared per-repository Cargo target dir; set as CARGO_TARGET_DIR so Rust builds reuse a warm cache. */
  readonly cargoTargetDir?: string;
};

/**
 * The reviewer's environment: the host's, minus every GitHub token and every PATH entry holding gh, with an empty gh
 * config directory inside the sandbox. Terminal prompts and ssh are disabled, so a stray `git push <url>` cannot borrow
 * a stored host login either. A built-in reviewer also gets the shared Cargo cache outside its throwaway checkout.
 * `hooks.reviewCommand` never uses this: an operator's own command keeps the host env.
 */
export function reviewerEnvironment(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: ReviewerEnvironmentOptions = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && !gitHubVar(name)) out[name] = value;
  for (const key of Object.keys(out).filter((name) => /^path$/i.test(name))) {
    const blocked = ghDirs(out[key]!, existsSync);
    out[key] = out[key]!.split(delimiter)
      .filter((entry) => entry.trim() !== "" && !blocked.has(cleanEntry(entry)))
      .join(delimiter);
  }
  const config = join(dir, "gh-config");
  mkdirSync(config, { recursive: true });
  out["GH_CONFIG_DIR"] = config;
  out["XDG_CONFIG_HOME"] = config;
  out["GIT_TERMINAL_PROMPT"] = "0";
  out["GIT_SSH_COMMAND"] = "git-ssh-disabled";
  if (opts.cargoTargetDir !== undefined) out["CARGO_TARGET_DIR"] = opts.cargoTargetDir;
  return out;
}

/** What one review's directory holds: the PR text, the exact diff under review, and the head checked out detached. */
export type ReviewSandboxInput = {
  readonly repo: string;
  readonly number?: number;
  readonly sha: string;
  /** Directory/job label when the sandbox is not named by a GitHub PR, e.g. `lane_<key>`. */
  readonly name?: string;
  /** Local checkout to fetch the reviewed commit from instead of GitHub (an unpushed lane tip). */
  readonly source?: string;
  /** Written to pr.md. */
  readonly pr: string;
  /** Written to pr.diff. */
  readonly diff: string;
  /** The reviewed project's checkout, whose node_modules is linked in; absent when there is none. */
  readonly projectDir?: string;
  /** Repository identity for the shared Cargo cache; defaults to `repo`. A lane passes its main checkout. */
  readonly cacheKey?: string;
};

/** The sandbox directory, the linked node_modules, and the shared per-repository Cargo target dir. */
export type ReviewSandbox = {
  readonly dir: string;
  readonly nodeModules: "linked" | "absent";
  readonly nodeModulesFrom?: string;
  readonly cargoTargetDir: string;
};
export type ReviewSandboxCleanup = {
  readonly removed: boolean;
  readonly path: string;
  readonly error?: string;
};
export type ReviewSandboxCleanupOptions = {
  readonly remove?: (dir: string) => void;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly wait?: (ms: number) => void;
  readonly now?: () => number;
};

const DEFAULT_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 250;

const waitSync = (ms: number): void => {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const errorText = (e: unknown): string => {
  const text = e instanceof Error ? e.message : String(e);
  return text.split(/\r?\n/)[0] ?? text;
};

const removeDirectory = (
  dir: string,
  opts: ReviewSandboxCleanupOptions = {},
): { readonly removed: boolean; readonly error?: string } => {
  const remove = opts.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }));
  const attempts = Math.max(1, opts.maxAttempts ?? DEFAULT_ATTEMPTS);
  const wait = opts.wait ?? waitSync;
  let lastError = "sandbox removal failed";
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      remove(dir);
      return { removed: true };
    } catch (e) {
      lastError = errorText(e);
      if (attempt + 1 < attempts) wait(opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    }
  }
  return { removed: false, error: lastError };
};

export function cleanupReviewSandbox(
  root: string,
  dir: string,
  job: string,
  opts: ReviewSandboxCleanupOptions = {},
): ReviewSandboxCleanup {
  unregisterLiveSandbox(root, dir);
  const link = join(dir, "repo", "node_modules");
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return cleanupReviewSandboxWithoutLink(root, dir, job, opts);
    }
    const error = errorText(e);
    const orphanError = recordOrphan(root, { path: dir, job, at: (opts.now ?? Date.now)(), error }, opts);
    return { removed: false, path: dir, error: `${error}${orphanError ?? ""}` };
  }
  return cleanupReviewSandboxWithoutLink(root, dir, job, opts);
}

function cleanupReviewSandboxWithoutLink(
  root: string,
  dir: string,
  job: string,
  opts: ReviewSandboxCleanupOptions,
): ReviewSandboxCleanup {
  const result = removeDirectory(dir, opts);
  if (result.removed) return { removed: true, path: dir };
  const error = result.error ?? "sandbox removal failed";
  const orphanError = recordOrphan(root, { path: dir, job, at: (opts.now ?? Date.now)(), error }, opts);
  return { removed: false, path: dir, error: `${error}${orphanError ?? ""}` };
}

/** Removes the sandbox; the linked node_modules is unlinked first so the project's own directory is never entered. */
export const removeReviewSandbox = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
};

/**
 * A throwaway directory for one review. It holds `pr.md` (the PR text), `pr.diff`, a `gh-config/` directory that starts
 * empty, and `repo/`, the exact head checked out detached with no remote. The reviewer gets it as its cwd, so it never
 * works in the caller's checkout. The caller removes the directory.
 */
export async function reviewSandbox(d: Deps, input: ReviewSandboxInput): Promise<ReviewSandbox> {
  const { repo, number, sha } = input;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`refusing to fetch head ${JSON.stringify(sha)}: not a commit sha`);
  const parent = join(d.store.root, "review-sandbox");
  mkdirSync(parent, { recursive: true });
  const label = input.name ?? `${repo.replace("/", "__")}_${number ?? 0}`;
  const dir = mkdtempSync(join(parent, `${label}-`));
  const cargoTargetDir = reviewCargoTargetDir(d.store.root, input.cacheKey ?? repo);
  registerLiveSandbox(d.store.root, dir);
  const run = async (cmd: string, argv: readonly string[]): Promise<string> => {
    const r = await d.exec(cmd, argv);
    if (r.code !== 0) throw new Error(`${cmd} ${argv.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  };
  try {
    writeFileSync(join(dir, "pr.md"), input.pr);
    writeFileSync(join(dir, "pr.diff"), input.diff);
    const checkout = join(dir, "repo");
    await run("git", ["init", "-q", checkout]);
    if (input.source !== undefined) {
      await run("git", ["-C", checkout, "fetch", "-q", "--no-tags", input.source, sha]);
    } else {
      // gh's own login and host, so the fetch works wherever the gh calls did (an SSH-set-up gh, GitHub Enterprise).
      const host = process.env["GH_HOST"] || "github.com";
      const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
      await run("git", [...auth, "-C", checkout, "fetch", "-q", "--depth", "1", `https://${host}/${repo}.git`, sha]);
    }
    await run("git", ["-C", checkout, "checkout", "-q", "--detach", sha]);
    // The throwaway may exist only as the fake's record; the link needs its directory.
    mkdirSync(checkout, { recursive: true });
    // An empty helper resets the host's, and the disabled ssh asker fails a push that names a remote URL.
    try {
      appendFileSync(
        join(checkout, ".git", "config"),
        "\n[credential]\n\thelper =\n[core]\n\tsshCommand = git-ssh-disabled\n",
      );
    } catch {
      // A stubbed checkout has no .git to configure.
    }
    const link = linkNodeModules(checkout, input.projectDir);
    mkdirSync(cargoTargetDir, { recursive: true });
    return {
      dir,
      nodeModules: link.state,
      cargoTargetDir,
      ...(link.from === undefined ? {} : { nodeModulesFrom: link.from }),
    };
  } catch (e) {
    cleanupReviewSandbox(d.store.root, dir, input.name ?? `${repo}#${number ?? 0}`);
    throw e;
  }
}
