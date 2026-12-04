// A LOST lane handed to a retry under the same key: the lost record is archived as history and its kept checkout is
// reused, so one key keeps naming one piece of work instead of forcing a second key for the same item.

import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { readJson, writeJson } from "./json-file.ts";
import { branchOf, createLaneWorktree, samePath, worktreeRoot } from "./lane-worktree.ts";
import { refText, sameSession } from "./refs.ts";
import { Refusal } from "./refusal.ts";
import type { Probe, SessionRef } from "./runtime/types.ts";
import type { Lane } from "./store-types.ts";

/** A lost record kept for inspection after a retry replaced it under the same key. */
export type ArchivedLane = Lane & { archivedAt: number };

const historyDir = (d: Deps): string => join(d.store.root, "state", "lane-history");

/** Copies a lost record to `state/lane-history/<key>@<createdAt>.json` once, and returns the history path. */
function archiveLostLane(d: Deps, lane: Lane, at: number): string {
  const dir = historyDir(d);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${lane.key}@${lane.createdAt}.json`);
  if (!existsSync(path)) writeJson(path, { ...lane, archivedAt: at });
  return path;
}

/** Every archived record for `key`, oldest first: what earlier attempts under the key left behind. */
export function laneHistory(d: Deps, key: string): ArchivedLane[] {
  const dir = historyDir(d);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith(`${key}@`) && f.endsWith(".json"))
    .map((f) => readJson<ArchivedLane>(join(dir, f)))
    .filter((lane): lane is ArchivedLane => lane !== undefined)
    .sort((a, b) => a.createdAt - b.createdAt);
}

type KeptWorktree = {
  readonly worktree: string;
  readonly repo: string;
  readonly baseSha: string;
  readonly tipSha: string;
};

export type StartTree = {
  readonly worktree: string | undefined;
  readonly baseSha: string | undefined;
  readonly tipSha: string | undefined;
  readonly created: boolean;
};

/**
 * The worktree a lost lane kept, when it is still that lane's checkout on `lane/<key>`: a retry reuses it instead of
 * recreating it. Undefined when the record kept no tree or the tree is gone; a tree that is there but is no longer the
 * lane's checkout is refused, never destroyed.
 */
export async function keptWorktree(d: Deps, lane: Lane, repo: string | undefined): Promise<KeptWorktree | undefined> {
  const worktree = lane.worktree;
  const oldRepo = lane.repo;
  const base = lane.baseSha;
  if (worktree === undefined || oldRepo === undefined || base === undefined || !existsSync(worktree)) return undefined;
  if (repo === undefined || !samePath(repo, oldRepo))
    throw new Refusal(
      `lane ${lane.key} is lost with its worktree at ${worktree} in ${oldRepo}; retry it there (--repo ${oldRepo}) ` +
        `or drop it first: dori done --drop ${lane.key} --reason <text>`,
    );
  const git = (argv: readonly string[]) => d.exec("git", ["-C", worktree, ...argv]);
  const top = await git(["rev-parse", "--show-toplevel"]);
  const head = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const tip = await git(["rev-parse", "HEAD"]);
  const ancestor = await git(["merge-base", "--is-ancestor", base, "HEAD"]);
  const why =
    top.code !== 0
      ? `git cannot read it: ${(top.stderr || top.stdout).trim()}`
      : !samePath(top.stdout.trim(), worktree)
        ? `it is the checkout at ${top.stdout.trim()}`
        : head.code !== 0 || head.stdout.trim() !== branchOf(lane.key)
          ? `it is on ${head.stdout.trim() || "no branch"}, not ${branchOf(lane.key)}`
          : tip.code !== 0
            ? "git cannot read its HEAD"
            : ancestor.code !== 0
              ? `its HEAD does not descend from the recorded base ${base.slice(0, 12)}`
              : undefined;
  if (why !== undefined)
    throw new Refusal(
      `lane ${lane.key} is lost and kept the worktree ${worktree}, but ${why}; inspect it, or drop the lane: ` +
        `dori done --drop ${lane.key} --reason <text>`,
    );
  return { worktree, repo: oldRepo, baseSha: base, tipSha: tip.stdout.trim() };
}

/**
 * The checkout a start commits in. A lost lane that kept its worktree hands that tree over (proved above); otherwise a
 * fresh tree is created, and only a tree this start created is discarded again when the pane fails to open.
 */
export async function startTree(
  d: Deps,
  key: string,
  repo: string | undefined,
  baseSha: string | undefined,
  kept: KeptWorktree | undefined,
): Promise<StartTree> {
  if (kept !== undefined)
    return { worktree: kept.worktree, baseSha: kept.baseSha, tipSha: kept.tipSha, created: false };
  if (repo === undefined || baseSha === undefined)
    return { worktree: undefined, baseSha: undefined, tipSha: undefined, created: false };
  try {
    const worktree = await createLaneWorktree(d, key, repo, baseSha);
    return { worktree, baseSha, tipSha: baseSha, created: true };
  } catch (e) {
    // Isolation is not optional: a lane that cannot get its own tree is refused with the reason, and the main
    // checkout is left exactly as it was. Starting the lane in the shared tree is the one thing we never do.
    if (e instanceof Refusal) throw e;
    const why = e instanceof Error ? e.message : String(e);
    throw new Refusal(
      `cannot create a worktree for lane ${key} under ${worktreeRoot(d)}: ${why}\n` +
        `the lane was not started and nothing was written to ${repo}; fix the reason, then retry: dori start ${key}`,
    );
  }
}

/**
 * Retires the lost record under `key` before a retry replaces it: a pane that came back is closed first (never a
 * role's, the caller's own, or one now running somewhere else), then the record is copied to lane-history. The active
 * record stays until the retry's own record saves, so a failed retry leaves the lost lane in place.
 */
export async function retireLostLane(d: Deps, lane: Lane): Promise<string> {
  const ref = lane.sessionRef;
  const mine = [...Object.values(d.store.roles()), d.runtimes.selfAny(process.env)].filter(
    (r): r is SessionRef => r !== undefined,
  );
  if (mine.some((r) => sameSession(r, ref)))
    throw new Refusal(
      `lane ${lane.key} is lost but its recorded session ${refText(ref)} is a registered role or this pane; it was ` +
        `not closed and the retry starts nothing - inspect that session and drop the lane by hand`,
    );
  const rt = d.runtimes.for(ref);
  let probe: Probe;
  try {
    probe = await rt.probe(ref);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Refusal(
      `lane ${lane.key} is lost; cannot check whether ${refText(ref)} is still alive (${why}), so the retry starts ` +
        `nothing: try again once the runtime answers`,
    );
  }
  if (probe.status !== "gone") {
    const expected = lane.worktree ?? lane.cwd;
    if (probe.cwd !== undefined && probe.cwd !== "" && !samePath(probe.cwd, expected))
      throw new Refusal(
        `lane ${lane.key} is lost, but ${refText(ref)} now runs in ${probe.cwd}, not ${expected}; it is not this ` +
          `lane's session, so it was not closed and the retry starts nothing`,
      );
    try {
      await rt.close(ref);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new Refusal(
        `lane ${lane.key} is lost and its pane ${refText(ref)} is still alive; closing it failed (${why}), so the ` +
          `retry starts nothing`,
      );
    }
  }
  // Re-read: a person may have dropped the lane while its pane was being closed, and a closed record is not replaced.
  const latest = d.store.lane(lane.key) ?? lane;
  if (latest.status !== "lost")
    throw new Refusal(`lane ${lane.key} became ${latest.status} while the retry started; nothing was started`);
  return archiveLostLane(d, latest, d.now());
}
