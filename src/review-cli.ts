// `dori review`: open one reviewer session for a lane's tip or a PR, record a verdict by hand, or list what is running.
// A review is a session duty supervises; the only non-session path is a manual --attest.

import { need, one, type Args } from "./cli-args.ts";
import { attest, isPrId } from "./gate.ts";
import type { Deps } from "./harness.ts";
import { attestLane, type LaneAttest } from "./lane-receipt.ts";
import { Refusal } from "./refusal.ts";
import { jobLabel } from "./review-run.ts";
import { startLaneReview, startPrReview } from "./review-session.ts";
import { reviewRunLines } from "./review-supervise.ts";

async function start(d: Deps, target: { readonly lane?: string; readonly pr?: string }, a: Args): Promise<number> {
  const model = one(a, "model");
  const restart = a.flags.has("restart");
  const started =
    target.lane !== undefined
      ? await startLaneReview(d, target.lane, { model, restart })
      : await startPrReview(d, target.pr!, { model, restart });
  const { job } = started;
  const state = started.existing ? "REVIEW_RUNNING" : started.restarted ? "REVIEW_RESTARTED" : "REVIEW_STARTED";
  console.log(`${state} ${jobLabel(job)} job=${job.job} pane=${job.session ?? "?"} prompt=${job.prompt}`);
  return 0;
}

/** Flags a still-documented script or prompt might pass; a review session never reads them, so accepting them silently would lie. */
const REMOVED_REVIEW_FLAGS: readonly { readonly flag: string; readonly why: string }[] = [
  {
    flag: "background",
    why: "every review is a session duty supervises and the command returns at once",
  },
  {
    flag: "job",
    why: "`dori review --list` shows the job, and each start prints its job id",
  },
  { flag: "legacy-kill", why: "`--restart` closes the live reviewer and opens a new one" },
];

/** A removed flag is a refusal naming its replacement, never a silently ignored word. */
function refuseRemovedFlags(a: Args): void {
  for (const { flag, why } of REMOVED_REVIEW_FLAGS)
    if (a.flags.has(flag)) throw new Refusal(`--${flag} was replaced: ${why}; drop --${flag}`);
}

async function attestCommand(d: Deps, a: Args, x: string | undefined, lane: string | undefined): Promise<number> {
  if (lane !== undefined && x !== undefined) throw new Refusal("give a PR or --lane, not both");
  const target = lane ?? need(x, "PR or lane key");
  const verdict = one(a, "verdict");
  if (verdict !== "CLEAR" && verdict !== "BLOCK") throw new Refusal("--attest needs --verdict CLEAR|BLOCK");
  const reviewer = need(one(a, "reviewer"), "--reviewer");
  const evidence = a.flags.get("evidence") ?? [];
  const summary = one(a, "summary");
  if (isPrId(target)) {
    const r = await attest(d, target, { verdict, reviewer, ...(summary === undefined ? {} : { summary }), evidence });
    console.log(`ATTESTED ${target} head=${r.sha} verdict=${r.verdict}`);
    return r.verdict === "CLEAR" ? 0 : 1;
  }
  const r: LaneAttest = await attestLane(d, target, {
    verdict,
    reviewer,
    evidence,
    ...(summary === undefined ? {} : { summary }),
  });
  console.log(`ATTESTED ${target} tip=${r.tip} verdict=${r.verdict}${r.kept ? " (kept)" : ""}`);
  return r.verdict === "CLEAR" ? 0 : 1;
}

export async function runReviewCommand(d: Deps, a: Args, x: string | undefined): Promise<number> {
  const lane = one(a, "lane");
  if (a.flags.has("list")) {
    const lines = reviewRunLines(d, true);
    for (const line of lines) console.log(line);
    if (lines.length === 0) console.log("REVIEWS none");
    return 0;
  }
  if (a.flags.has("attest")) return attestCommand(d, a, x, lane);
  refuseRemovedFlags(a);
  if (lane !== undefined) {
    if (x !== undefined) throw new Refusal("give a PR or --lane, not both");
    return start(d, { lane }, a);
  }
  const target = need(x, "PR or lane key");
  if (isPrId(target)) return start(d, { pr: target }, a);
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(target)) throw new Refusal(`unknown review target ${target}`);
  return start(d, { lane: target }, a);
}
