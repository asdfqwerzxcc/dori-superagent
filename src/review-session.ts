// Opening one review: resolve the lane or PR under review, write its prompt and diff into a review directory, and open
// the reviewer as a session in a tab of its own.

import { shq } from "./delivery.ts";
import type { Deps } from "./harness.ts";
import { planLane, planPr, prView } from "./review-plan.ts";
import { refText } from "./refs.ts";
import { Refusal } from "./refusal.ts";
import { activeJobs, firstLine, laneJob, prJob, reviewCapacity, writeRunJob, type ReviewRunJob } from "./review-run.ts";
import { openSession, parseRef } from "./runtime/types.ts";

/** One diff, one verdict: reviews run one at a time on this host, whatever free memory would allow. */
export const REVIEW_SERIAL = 1;

export type StartReview = { readonly job: ReviewRunJob; readonly existing: boolean; readonly restarted: boolean };

type Plan = {
  readonly id: string;
  readonly sha: string;
  readonly dir: string;
  readonly promptPath: string;
  readonly cwd: string;
  /** Set when the receipt this review writes is the lane receipt (a `--lane` run). */
  readonly lane?: string;
  readonly base?: string;
  readonly diffPath?: string;
  /** Set when the receipt is the PR receipt at `sha`. */
  readonly pr?: string;
};

/**
 * Refuses a start this host cannot carry, or returns the live session a start would duplicate. Runs before the plan is
 * built, so a refusal costs no gh call and leaves no half-written review directory.
 */
function admit(d: Deps, existing: ReviewRunJob | undefined, restart: boolean): { readonly existing?: ReviewRunJob } {
  if (existing !== undefined && !restart) return { existing };
  const host = d.host();
  if (reviewCapacity(host) < 1)
    throw new Refusal(
      `free memory ${host.memFreePct}% (${host.memFreeMb} MB) holds 0 reviewer sessions (one needs about 500 MB); ` +
        `nothing was started. Free memory, then run the review again`,
    );
  const others = activeJobs(d.store.root).filter((job) => job.job !== existing?.job);
  if (others.length >= REVIEW_SERIAL)
    throw new Refusal(
      `a review is already running (${others[0]!.job}); reviews run one at a time on this host. ` +
        `Wait for it to finish, then run the review again`,
    );
  return {};
}

/**
 * Opens one reviewer session for an admitted plan: writes its record, closes the pane a restart replaces, and starts the
 * agent in a tab of its own.
 */
async function open(
  d: Deps,
  planned: Plan,
  opts: { readonly model?: string | undefined },
  replacing: ReviewRunJob | undefined,
): Promise<StartReview> {
  const rt = d.runtimes.default;
  if (rt.kind === "omo-host")
    throw new Refusal(
      "reviews run as terminal sessions (herdr or hc) and the selected runtime is omo-host, which has no panes; " +
        "select a terminal runtime, then run the review again",
    );
  const oldRef = replacing?.session === undefined ? undefined : parseRef(replacing.session);
  if (replacing !== undefined && oldRef !== undefined)
    await d.runtimes
      .for(oldRef)
      .close(oldRef)
      .catch(() => undefined);
  const record: ReviewRunJob = {
    job: planned.id,
    ...(planned.lane === undefined ? {} : { lane: planned.lane }),
    ...(planned.pr === undefined ? {} : { pr: planned.pr }),
    sha: planned.sha,
    state: "starting",
    startedAt: d.now(),
    dir: planned.dir,
    prompt: planned.promptPath,
    ...(planned.base === undefined ? {} : { base: planned.base }),
    ...(planned.diffPath === undefined ? {} : { diffPath: planned.diffPath }),
    ...(opts.model === undefined ? {} : { model: opts.model }),
  };
  writeRunJob(d.store.root, record);
  const self = d.runtimes.selfAny(process.env);
  try {
    const group = self?.runtime === rt.kind ? self.group : await rt.createGroup("dori", planned.cwd);
    const kickoff = `Read your review brief at ${planned.promptPath} and carry it out. Your review job is ${planned.id}.`;
    const command =
      opts.model === undefined
        ? `${d.agentCmd} ${shq(kickoff)}`
        : `${d.agentCmd} --model ${shq(opts.model)} ${shq(kickoff)}`;
    const ref = await openSession(
      rt,
      {
        name: `review-${planned.id}`,
        role: "review",
        container: "tab",
        cwd: planned.cwd,
        env: { DORI_HOME: d.store.root, DORI_REVIEW_JOB: planned.id },
        ...(group === undefined ? {} : { group }),
      },
      command,
    );
    const job: ReviewRunJob = { ...record, session: refText(ref) };
    writeRunJob(d.store.root, job);
    return { job, existing: false, restarted: replacing !== undefined };
  } catch (e) {
    writeRunJob(d.store.root, {
      ...record,
      state: "failed",
      stop: "reviewer_dead",
      error: `the reviewer session did not open: ${firstLine(e)}`,
      finishedAt: d.now(),
    });
    throw e;
  }
}

export async function startLaneReview(
  d: Deps,
  key: string,
  opts: { readonly model?: string | undefined; readonly restart?: boolean | undefined } = {},
): Promise<StartReview> {
  const live = laneJob(d.store.root, key);
  const admitted = admit(d, live, opts.restart === true);
  if (admitted.existing !== undefined) return { job: admitted.existing, existing: true, restarted: false };
  const planned = await planLane(d, key, opts.model);
  return open(d, planned, opts, live?.sha === planned.sha ? live : undefined);
}

export async function startPrReview(
  d: Deps,
  pr: string,
  opts: { readonly model?: string | undefined; readonly restart?: boolean | undefined } = {},
): Promise<StartReview> {
  const view = await prView(d, pr);
  const live = prJob(d.store.root, pr, view.headRefOid);
  const admitted = admit(d, live, opts.restart === true);
  if (admitted.existing !== undefined) return { job: admitted.existing, existing: true, restarted: false };
  return open(d, await planPr(d, pr, opts.model), opts, live);
}
