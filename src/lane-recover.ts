// Automated recovery for a wedged lane: keep its checkpoint commit, close the session and drop the lane with a reason,
// verify the checkpoint still resolves, then open a replacement lane whose brief merges it and continues the rest.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { need, one, type Args } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { gitOut, short } from "./lane-repo.ts";
import { branchOf } from "./lane-worktree.ts";
import { done, startLane } from "./lanes.ts";
import { refText } from "./refs.ts";
import { Refusal } from "./refusal.ts";
import type { ExecResult } from "./runtime/exec.ts";
import { KEY_RE, reservedKey, type Lane } from "./store-types.ts";

const FOOTER_MARK = "## Lane rules (added by dori";

export const checkpointRef = (key: string, sha: string): string => `refs/dori/checkpoints/${key}/${short(sha)}`;

const gitWhy = (r: ExecResult): string => (r.stderr || r.stdout).trim() || `git exited ${r.code}`;

export type RecoverOptions = {
  readonly brief?: string;
  readonly as?: string;
  readonly model?: string;
  readonly category?: string;
  readonly cwd?: string;
  readonly group?: string;
};

export type RecoverResult = {
  readonly key: string;
  readonly replacement: Lane;
  readonly checkpoint?: { readonly sha: string; readonly ref: string };
  readonly reason: string;
};

export function recoveryBrief(input: {
  readonly original: string;
  readonly key: string;
  readonly session: string;
  readonly checkpoint?: { readonly sha: string; readonly ref: string };
}): string {
  const lines = [
    `## Recovery from wedged lane \`${input.key}\``,
    `The previous session ${input.session} for lane \`${input.key}\` wedged (its agent loop stopped writing its ` +
      `transcript with the pane turn frozen and no child process in the worktree) and was closed.`,
  ];
  if (input.checkpoint !== undefined) {
    lines.push(
      `A checkpoint commit was preserved: \`${input.checkpoint.sha}\` (ref \`${input.checkpoint.ref}\`).`,
      "Merge the prior checkpoint first, then do only what remains:",
      "```",
      `git merge --no-edit ${input.checkpoint.sha}`,
      "```",
      "After merging, check `git log --oneline -5` and the checkpoint diff to see what is already done. " +
        "Do not redo finished work in the original brief below; finish only what remains.",
    );
  } else {
    lines.push("The wedged lane left no checkpoint commit; execute the original brief below from the start.");
  }
  lines.push("", "## Original brief (verbatim)", "", input.original);
  return `${lines.join("\n")}\n`;
}

async function preserveCheckpoint(
  d: Deps,
  lane: Lane,
  key: string,
): Promise<{ readonly sha: string; readonly ref: string } | undefined> {
  const repo = lane.repo;
  if (repo === undefined) return undefined;
  let sha: string | undefined;
  const worktree = lane.worktree;
  if (worktree !== undefined && existsSync(worktree)) {
    const status = await d.exec("git", ["-C", worktree, "status", "--porcelain"]);
    if (status.code !== 0)
      throw new Refusal(`lane ${key}: cannot read worktree ${worktree}: ${gitWhy(status)}; nothing was changed`);
    if (status.stdout.trim() !== "") {
      const add = await d.exec("git", ["-C", worktree, "add", "-A"]);
      if (add.code !== 0)
        throw new Refusal(`lane ${key}: cannot stage the checkpoint: ${gitWhy(add)}; nothing was changed`);
      const commit = await d.exec("git", [
        "-C",
        worktree,
        "commit",
        "--no-verify",
        "-m",
        `wip: ${key} checkpoint before wedge recovery`,
      ]);
      if (commit.code !== 0)
        throw new Refusal(`lane ${key}: cannot commit the checkpoint: ${gitWhy(commit)}; the lane was not dropped`);
    }
    sha = await gitOut(d, worktree, ["rev-parse", "HEAD"]);
    if (sha === undefined) throw new Refusal(`lane ${key}: cannot read HEAD of ${worktree}; nothing was changed`);
  } else {
    sha = await gitOut(d, repo, ["rev-parse", "--verify", `refs/heads/${branchOf(key)}^{commit}`]);
  }
  if (sha === undefined || sha === lane.baseSha) return undefined;
  const ref = checkpointRef(key, sha);
  const update = await d.exec("git", ["-C", repo, "update-ref", ref, sha]);
  if (update.code !== 0)
    throw new Refusal(
      `lane ${key}: cannot preserve checkpoint ${short(sha)} at ${ref}: ${gitWhy(update)}; the lane was not dropped`,
    );
  return { sha, ref };
}

function nextFreeKey(d: Deps, key: string): string {
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${key.slice(0, 40 - suffix.length)}${suffix}`;
    if (d.store.lane(candidate) === undefined && !existsSync(d.store.briefPath(candidate))) return candidate;
  }
}

export async function recoverLane(d: Deps, key: string, opts: RecoverOptions = {}): Promise<RecoverResult> {
  const lane = d.store.lane(key);
  if (lane === undefined) throw new Refusal(`no lane ${key}`);
  if (lane.status === "done" || lane.status === "dropped")
    throw new Refusal(`lane ${key} is ${lane.status}, not open for recovery`);
  if (lane.migration === true) throw new Refusal(`lane ${key} is being migrated; nothing was changed`);
  if (lane.machine !== undefined)
    throw new Refusal(
      `lane ${key} runs on ${lane.machine}; dori recover supports local herdr and hc lanes only; nothing was changed`,
    );
  if (lane.sessionRef.runtime !== "herdr" && lane.sessionRef.runtime !== "hc")
    throw new Refusal(
      `lane ${key} has unsupported runtime ${lane.sessionRef.runtime}; dori recover supports local herdr and hc ` +
        "lanes only; nothing was changed",
    );
  const newKey = opts.as ?? nextFreeKey(d, key);
  if (!KEY_RE.test(newKey)) throw new Refusal(`lane key must match ${KEY_RE}`);
  const reserved = reservedKey(newKey);
  if (reserved) throw new Refusal(reserved);
  if (d.store.lane(newKey) !== undefined)
    throw new Refusal(`lane ${newKey} already exists; choose another --as or omit it; nothing was changed`);
  const briefPath = d.store.briefPath(newKey);
  if (existsSync(briefPath))
    throw new Refusal(`brief file ${briefPath} already exists; choose another --as or omit it; nothing was changed`);
  const sourcePath = opts.brief ?? lane.brief;
  if (!existsSync(sourcePath)) throw new Refusal(`no brief file ${sourcePath}`);
  const sourceText = readFileSync(sourcePath, "utf8");
  const cut = sourceText.indexOf(FOOTER_MARK);
  const original = (cut < 0 ? sourceText : sourceText.slice(0, cut)).trimEnd();
  const repo = lane.repo;
  const checkpoint = await preserveCheckpoint(d, lane, key);
  const keptText = checkpoint === undefined ? "" : ` and its checkpoint preserved at ${checkpoint.ref}`;
  const reason = checkpoint
    ? `wedge recovery: session ended; checkpoint ${short(checkpoint.sha)} preserved at ${checkpoint.ref}`
    : "wedge recovery: session ended; no checkpoint commit (lane had no commits)";
  await done(d, key, { drop: reason });
  if (checkpoint !== undefined && repo !== undefined) {
    const kept = await gitOut(d, repo, ["rev-parse", "--verify", `${checkpoint.ref}^{commit}`]);
    if (kept !== checkpoint.sha)
      throw new Refusal(
        `lane ${key} was dropped, but checkpoint ${checkpoint.sha} is not readable at ${checkpoint.ref}; ` +
          "restore the commit before starting a replacement",
      );
  }
  try {
    writeFileSync(
      briefPath,
      recoveryBrief({
        original,
        key,
        session: refText(lane.sessionRef),
        ...(checkpoint === undefined ? {} : { checkpoint }),
      }),
      { flag: "wx" },
    );
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Refusal(
      `lane ${key} was dropped${keptText}, but the replacement brief ${briefPath} could not be written: ${why}`,
    );
  }
  const model = opts.model ?? lane.model;
  const category = opts.category ?? lane.category;
  let replacement: Lane;
  try {
    replacement = await startLane(d, newKey, briefPath, {
      cwd: opts.cwd ?? repo ?? lane.cwd,
      ...(opts.group === undefined || opts.group === "" ? {} : { group: opts.group }),
      ...(model === undefined ? {} : { model }),
      ...(category === undefined ? {} : { category }),
    });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Refusal(
      `lane ${key} was dropped${keptText}, but the replacement did not start: ${why}\nreplacement brief: ${briefPath}`,
    );
  }
  return {
    key,
    replacement,
    ...(checkpoint === undefined ? {} : { checkpoint }),
    reason,
  };
}

export async function runRecover(d: Deps, a: Args): Promise<number> {
  const key = need(a.pos[1], "lane key");
  const brief = one(a, "brief");
  const as = one(a, "as");
  const model = one(a, "model");
  const category = one(a, "category");
  const cwd = one(a, "cwd");
  const group = one(a, "group") ?? one(a, "workspace");
  const result = await recoverLane(d, key, {
    ...(brief === undefined ? {} : { brief }),
    ...(as === undefined ? {} : { as }),
    ...(model === undefined ? {} : { model }),
    ...(category === undefined ? {} : { category }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(group === undefined ? {} : { group }),
  });
  console.log(
    `RECOVERED ${key} replacement=${result.replacement.key} pane=${refText(result.replacement.sessionRef)} ` +
      `checkpoint=${result.checkpoint?.sha ?? "none"} ref=${result.checkpoint?.ref ?? "none"} ` +
      `brief=${result.replacement.brief}`,
  );
  return 0;
}
