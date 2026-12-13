// The built-in reviewer's working directory: a throwaway checkout of the exact PR head, so a review never runs in the
// caller's checkout. The reviewer gets a shell but no GitHub: its environment loses every token and the gh binary on
// PATH, its gh config is an empty sandbox directory, and the checkout has no remote or usable credential helper.

import {
  appendFileSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { linkNodeModules } from "./review-sandbox-link.ts";

export { reviewerEnvironment } from "./review-sandbox-env.ts";
export { removeReviewSandbox } from "./review-sandbox-link.ts";

/** The built-in reviewer's tool set: it reads, greps and runs read-only verification, but cannot reach GitHub. */
export const REVIEWER_TOOLS = "read,grep,find,ls,bash";

/** What one review's directory holds: the PR text, the exact diff under review, and the head checked out detached. */
export type ReviewSandboxInput = {
  readonly repo: string;
  readonly number: number;
  readonly sha: string;
  /** Written to pr.md. */
  readonly pr: string;
  /** Written to pr.diff; for a lane PR this is the saved lane diff the receipt is attested against. */
  readonly diff: string;
  /** The reviewed project's checkout, whose node_modules is linked in; absent when there is none. */
  readonly projectDir?: string;
};

/** The sandbox directory, and whether the project's node_modules was linked into the checkout. */
export type ReviewSandbox = { readonly dir: string; readonly nodeModules: "linked" | "absent" };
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

type OrphanSandbox = { readonly path: string; readonly job: string; readonly at: number; readonly error: string };
const ORPHAN_FILE = (root: string): string => join(root, "state", "reviews", "orphan-sandboxes.txt");
const ORPHAN_LOCK = (root: string): string => `${ORPHAN_FILE(root)}.lock`;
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

const readOrphans = (root: string): OrphanSandbox[] => {
  try {
    return readFileSync(ORPHAN_FILE(root), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const value: unknown = JSON.parse(line);
          if (value === null || typeof value !== "object") return [];
          const record = value as Partial<OrphanSandbox>;
          return typeof record.path === "string" &&
            typeof record.job === "string" &&
            typeof record.at === "number" &&
            typeof record.error === "string"
            ? [{ path: record.path, job: record.job, at: record.at, error: record.error }]
            : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
};

const writeOrphans = (root: string, records: readonly OrphanSandbox[]): void => {
  const path = ORPHAN_FILE(root);
  if (records.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(join(root, "state", "reviews"), { recursive: true });
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, { mode: 0o600 });
};

function withOrphanLock<T>(root: string, action: () => T): T {
  const lock = ORPHAN_LOCK(root);
  mkdirSync(join(root, "state", "reviews"), { recursive: true });
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const fd = openSync(lock, "wx");
      try {
        return action();
      } finally {
        closeSync(fd);
        rmSync(lock, { force: true });
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 39) throw e;
      waitSync(25);
    }
  }
  throw new Error("orphan sandbox lock was not acquired");
}

const recordOrphan = (root: string, record: OrphanSandbox): string | undefined => {
  try {
    withOrphanLock(root, () => writeOrphans(root, [...readOrphans(root), record]));
    return undefined;
  } catch (e) {
    return `; could not record orphan: ${errorText(e)}`;
  }
};

export function cleanupReviewSandbox(
  root: string,
  dir: string,
  job: string,
  opts: ReviewSandboxCleanupOptions = {},
): ReviewSandboxCleanup {
  const link = join(dir, "repo", "node_modules");
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return cleanupReviewSandboxWithoutLink(root, dir, job, opts);
    }
    const error = errorText(e);
    const orphanError = recordOrphan(root, { path: dir, job, at: (opts.now ?? Date.now)(), error });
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
  const orphanError = recordOrphan(root, { path: dir, job, at: (opts.now ?? Date.now)(), error });
  return { removed: false, path: dir, error: `${error}${orphanError ?? ""}` };
}

export function sweepReviewSandboxOrphans(
  root: string,
  opts: ReviewSandboxCleanupOptions = {},
): { readonly attempted: number; readonly removed: number; readonly remaining: number } {
  return withOrphanLock(root, () => {
    const records = readOrphans(root);
    const remaining: OrphanSandbox[] = [];
    let removed = 0;
    for (const record of records) {
      const result = removeDirectory(record.path, opts);
      if (result.removed) removed++;
      else remaining.push({ ...record, error: result.error ?? record.error, at: (opts.now ?? Date.now)() });
    }
    writeOrphans(root, remaining);
    return { attempted: records.length, removed, remaining: remaining.length };
  });
}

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
  const dir = mkdtempSync(join(parent, `${repo.replace("/", "__")}_${number}-`));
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
    // gh's own login and host, so the fetch works wherever the gh calls did (an SSH-set-up gh, GitHub Enterprise).
    const host = process.env["GH_HOST"] || "github.com";
    const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
    await run("git", [...auth, "-C", checkout, "fetch", "-q", "--depth", "1", `https://${host}/${repo}.git`, sha]);
    await run("git", ["-C", checkout, "checkout", "-q", "--detach", sha]);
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
    return { dir, nodeModules: linkNodeModules(checkout, input.projectDir) };
  } catch (e) {
    cleanupReviewSandbox(d.store.root, dir, `${repo}#${number}`);
    throw e;
  }
}
