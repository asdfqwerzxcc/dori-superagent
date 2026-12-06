// What a review session reads: the prompt, the diff file it points at, and the checkout around the change. Written
// before the pane opens, so the reviewer never reads a half-written brief.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gh, isPrId, parsePr } from "./gate.ts";
import { prompt, type Deps } from "./harness.ts";
import { savedDiffBase } from "./lane-review-binding.ts";
import { laneRepo } from "./lane-repo.ts";
import { saveLaneDiff } from "./lane-receipt.ts";
import { Refusal } from "./refusal.ts";
import { reviewDir, reviewRunId } from "./review-run.ts";
import { capBrief, laneContract } from "./review-text.ts";
import { CEILING_VARS } from "./worker-limits.ts";

const LANE_BRANCH_RE = /^lane\/([a-z][a-z0-9-]{1,40})$/;

export type Plan = {
  readonly id: string;
  readonly sha: string;
  readonly dir: string;
  readonly promptPath: string;
  readonly cwd: string;
  readonly verdictPath: string;
  readonly base?: string;
  readonly diffPath?: string;
  readonly lane?: string;
  readonly pr?: string;
  /** Both identities of the reviewed diff, so a re-review can drop the CLEAR receipts it supersedes. */
  readonly ids?: { readonly patchId: string; readonly contentId: string };
};

type PrView = { headRefOid: string; title?: string; body?: string; headRefName?: string };

export async function prView(d: Deps, pr: string): Promise<PrView> {
  const ref = parsePr(pr);
  const raw = await gh(d, [
    "pr",
    "view",
    String(ref.number),
    "--repo",
    ref.repo,
    "--json",
    "headRefOid,title,body,headRefName",
  ]);
  const parsed = JSON.parse(raw) as Partial<PrView>;
  if (typeof parsed.headRefOid !== "string" || !/^[0-9a-f]{40}$/.test(parsed.headRefOid))
    throw new Refusal(`${pr}: gh printed no usable headRefOid; the review needs the exact head`);
  return {
    headRefOid: parsed.headRefOid,
    ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
    ...(typeof parsed.body === "string" ? { body: parsed.body } : {}),
    ...(typeof parsed.headRefName === "string" ? { headRefName: parsed.headRefName } : {}),
  };
}

/** The lane's own diff, saved as the artifact `--attest` binds, and a prompt that points at it. */
export async function planLane(d: Deps, key: string, model: string | undefined): Promise<Plan> {
  const { tip, base, patch } = await saveLaneDiff(d, key);
  const lane = d.store.lane(key);
  if (lane === undefined) throw new Refusal(`no lane ${key}`);
  const repo = laneRepo(lane);
  const diffPath = d.store.laneDiffPath(key, tip);
  const brief = capBrief(laneContract((await Bun.file(lane.brief).text()).trim()));
  const id = reviewRunId(`lane-${key}`);
  const dir = reviewDir(d.store.root, id);
  mkdirSync(dir, { recursive: true });
  const promptPath = join(dir, "prompt.md");
  const verdictPath = join(dir, "verdict.txt");
  const text = prompt("review-lane.md", {
    verdictPath,
    key,
    tip,
    base,
    brief,
    diffPath,
    checkout: repo,
    job: id,
    dori: d.doriCmd,
    ...CEILING_VARS,
    ...(model === undefined ? {} : { model }),
  });
  writeFileSync(promptPath, `${text.trimEnd()}\n`);
  return {
    id,
    sha: tip,
    dir,
    promptPath,
    verdictPath,
    cwd: repo,
    lane: key,
    base,
    diffPath,
    ...(patch.kind === "ok" ? { ids: patch.ids } : {}),
  };
}

/** A PR review: the saved lane diff and its checkout when the head is a lane here, else the PR's own diff. */
export async function planPr(d: Deps, pr: string, model: string | undefined): Promise<Plan> {
  if (!isPrId(pr)) throw new Refusal(`PR must look like owner/repo#123, got ${pr}`);
  const view = await prView(d, pr);
  const sha = view.headRefOid;
  const id = reviewRunId(pr);
  const dir = reviewDir(d.store.root, id);
  mkdirSync(dir, { recursive: true });
  const promptPath = join(dir, "prompt.md");
  const diffPath = join(dir, "pr.diff");
  const verdictPath = join(dir, "verdict.txt");
  const common = { pr, job: id, dori: d.doriCmd, ...CEILING_VARS, ...(model === undefined ? {} : { model }) };
  const key = LANE_BRANCH_RE.exec(view.headRefName ?? "")?.[1];
  const lane = key === undefined ? undefined : d.store.lane(key);
  if (lane !== undefined && lane.baseSha !== undefined) {
    const saved = await Bun.file(d.store.laneDiffPath(lane.key, sha))
      .text()
      .catch(() => "");
    if (saved.trim() !== "") {
      writeFileSync(diffPath, saved);
      const repo = laneRepo(lane);
      const base = (await savedDiffBase(d, lane, repo, sha)) ?? lane.baseSha;
      const brief = capBrief(laneContract((await Bun.file(lane.brief).text()).trim()));
      const text = prompt("review-lane.md", {
        ...common,
        key: lane.key,
        tip: sha,
        base,
        brief,
        diffPath,
        verdictPath,
        checkout: repo,
      });
      writeFileSync(promptPath, `${text.trimEnd()}\n`);
      return { id, pr, sha, dir, promptPath, verdictPath, cwd: repo, base, diffPath };
    }
  }
  const ref = parsePr(pr);
  writeFileSync(diffPath, await gh(d, ["pr", "diff", String(ref.number), "--repo", ref.repo]));
  writeFileSync(join(dir, "pr.md"), `${view.title ?? ""}\n\n${view.body ?? ""}`.trim());
  const text = prompt("review.md", {
    ...common,
    sha,
    title: view.title ?? "",
    body: view.body ?? "",
    diffPath,
    verdictPath,
  });
  writeFileSync(promptPath, `${text.trimEnd()}\n`);
  return { id, pr, sha, dir, promptPath, verdictPath, cwd: dir, diffPath };
}
