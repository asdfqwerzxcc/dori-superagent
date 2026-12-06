// Duty's half of a review session: read the pane, keep its last row as progress, take the verdict the reviewer printed
// there or wrote to verdict.txt, record the receipt, close the pane. A pane that goes silent or dies is a failure
// record, never a pass, and its one retry is a new session.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { outputRegion } from "./lane-watch.ts";
import { fail, jobTarget, recordVerdict, settle, type DrainOptions } from "./review-end.ts";
import type { ReviewRunEvent } from "./review-events.ts";
import { claimMarker, pruneRuns, releaseMarker } from "./review-meta.ts";
import {
  activeJobs,
  duration,
  firstLine,
  jobLabel,
  lastNonEmptyLine,
  progressOf,
  REVIEW_LAUNCH_MS,
  REVIEW_SLOW_MS,
  REVIEW_STALL_MS,
  runFiles,
  writeRunJob,
  type ReviewRunJob,
} from "./review-run.ts";
import { parseRef } from "./runtime/types.ts";
import { scanVerdicts } from "./verdict.ts";

const SCREEN_LINES = 80;

/**
 * omo draws transcript output behind one gutter column, so a verdict the reviewer printed arrives as ` VERDICT: CLEAR`
 * unless the pane is read unwrapped, while `scanVerdicts` ignores every indented line. Removing that one gutter space
 * restores the reviewer's own column; anything the reviewer indented further, and every bullet, stays indented and never
 * decides.
 */
const stripGutter = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line.startsWith(" ") ? line.slice(1) : line))
    .join("\n");

/** The verdict the reviewer printed on its pane: the primary source, so a printed answer survives a file that never came. */
function verdictOnScreen(screen: string): "CLEAR" | "BLOCK" | undefined {
  for (const text of [outputRegion(screen), outputRegion(stripGutter(screen))]) {
    const scan = scanVerdicts(text);
    if (scan.kind === "verdict") return scan.verdict;
  }
  return undefined;
}

/**
 * The verdict the reviewer wrote to `verdict.txt`: the second source, and the one that outlives the pane. The prompt
 * names the review directory, but a reviewer that saves from its own checkout puts the file next to that checkout, so the
 * recorded `verdictAt` path is read too. A file written through a terminal-safe path can carry the same gutter, so both
 * forms are read; two forms that disagree are `ambiguous` and never a verdict.
 */
function verdictInFile(job: ReviewRunJob): "CLEAR" | "BLOCK" | "ambiguous" | undefined {
  const paths = [join(job.dir, "verdict.txt"), ...(job.verdictAt === undefined ? [] : [job.verdictAt])];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      const text = readFileSync(path, "utf8");
      for (const form of [text, stripGutter(text)]) {
        const scan = scanVerdicts(form);
        if (scan.kind === "verdict") return scan.verdict;
        if (scan.kind === "ambiguous") return "ambiguous";
      }
    } catch {
      // An unreadable verdict file is retried next pass.
    }
  }
  return undefined;
}

/**
 * The verdict a reviewer left, read from both sources before any pane state can fail it: a reviewer that writes
 * `verdict.txt` and exits closes its pane (on hc it reports `finished`, which probes as gone), and its answer must still
 * be the receipt.
 */
function leftVerdict(job: ReviewRunJob, screen: string): "CLEAR" | "BLOCK" | undefined {
  const printed = verdictOnScreen(screen);
  if (printed !== undefined) return printed;
  const filed = verdictInFile(job);
  return filed === "ambiguous" ? undefined : filed;
}

/**
 * Watches every review session: keeps its last row as progress, takes the verdict the reviewer left, and closes the
 * pane. A pane that dies or shows no new output for `stallMs` is a failure record plus one new session, but only when it
 * left no verdict. Age alone never stops a live review; it only triggers one notice to the lead.
 */
export async function drainReviewRuns(d: Deps, opts: DrainOptions = {}): Promise<ReviewRunEvent[]> {
  const events: ReviewRunEvent[] = [];
  const longMs = opts.longMs ?? REVIEW_SLOW_MS;
  const launchMs = opts.launchMs ?? REVIEW_LAUNCH_MS;
  const stallMs = opts.stallMs ?? REVIEW_STALL_MS;
  for (const { job: listed } of runFiles(d.store.root)) {
    if (listed.state === "done" || listed.state === "failed") {
      await settle(d, listed, events, opts);
      continue;
    }
    const elapsed = Math.max(0, d.now() - listed.startedAt);
    const ref = listed.session === undefined ? undefined : parseRef(listed.session);
    if (ref === undefined) {
      if (elapsed >= launchMs) {
        const gone = await fail(d, listed, "reviewer_dead", "the reviewer session never reported a pane");
        writeRunJob(d.store.root, gone);
        await settle(d, gone, events, opts);
      } else
        events.push({ ...jobTarget(listed), action: "review-starting", detail: `${duration(elapsed)}; no pane yet` });
      continue;
    }
    const rt = d.runtimes.for(ref);
    let status: string;
    let probeError: unknown;
    let screen = "";
    try {
      status = (await rt.probe(ref)).status;
      if (status !== "gone") screen = await rt.read(ref, SCREEN_LINES);
    } catch (e) {
      status = "unknown";
      probeError = e;
    }
    // Both sources are read before the pane state decides anything: the pane is the same read this pass already did,
    // and verdict.txt is read whether or not the pane exists.
    const verdict = leftVerdict(listed, screen);
    if (verdict !== undefined) {
      let done: ReviewRunJob;
      try {
        done = await recordVerdict(d, listed, verdict);
      } catch (e) {
        done = await fail(d, listed, "reviewer_dead", `the verdict ${verdict} could not be recorded: ${firstLine(e)}`);
      }
      writeRunJob(d.store.root, done);
      await settle(d, done, events, opts);
      continue;
    }
    // No verdict was left, so a closed pane is a death and a silence is a stall. Only now is the pane a reason to fail.
    if (status === "gone") {
      const dead = await fail(d, listed, "reviewer_dead", "the reviewer pane closed without a verdict");
      writeRunJob(d.store.root, dead);
      await settle(d, dead, events, opts);
      continue;
    }
    const silentSoFar = d.now() - (listed.lastOutputAt ?? listed.startedAt);
    if (silentSoFar >= stallMs) {
      const why = probeError === undefined ? null : firstLine(probeError);
      const stalled = await fail(
        d,
        listed,
        "reviewer_timeout",
        `no new output for ${duration(silentSoFar)}${why === null ? "" : ` (pane unreadable: ${why})`}`,
      );
      writeRunJob(d.store.root, stalled);
      await settle(d, stalled, events, opts);
      continue;
    }
    const digest = outputRegion(screen);
    const moved = digest !== "" && digest !== listed.screen;
    const row = lastNonEmptyLine(digest);
    const next: ReviewRunJob = {
      ...listed,
      state: "reviewing",
      ...(moved ? { screen: digest, lastOutputAt: d.now() } : {}),
      ...(row === undefined ? {} : { lastLine: row }),
    };
    if (moved || listed.state === "starting") writeRunJob(d.store.root, next);
    events.push({
      ...jobTarget(next),
      action: listed.state === "starting" ? "review-starting" : "review-running",
      detail: `${duration(elapsed)}; ${progressOf(next, d.now())}; pane ${status}`,
    });
    if (elapsed >= longMs && next.slowNotifiedAt === undefined) await slowOnce(d, next, elapsed, ref, events);
  }
  pruneRuns(d.store.root, d.now());
  return events;
}

async function slowOnce(
  d: Deps,
  job: ReviewRunJob,
  elapsed: number,
  ref: { readonly id: string },
  events: ReviewRunEvent[],
): Promise<void> {
  if (!claimMarker(d.store.root, job.job, "slow")) return;
  const text =
    `[REVIEW ${jobLabel(job)}] still running after ${duration(elapsed)}; not interrupted (job ${job.job}). ` +
    `${progressOf(job, d.now())}; pane ${ref.id}`;
  try {
    if ((await tellLead(d, text, "review")) === undefined) return releaseMarker(d.store.root, job.job, "slow");
    writeRunJob(d.store.root, { ...job, slowNotifiedAt: d.now() });
    events.push({ ...jobTarget(job), action: "review-slow", detail: "notified once; left running" });
  } catch {
    releaseMarker(d.store.root, job.job, "slow");
  }
}

/** One line per active review for `dori status`, or every recent row for `dori review --list`. */
export function reviewRunLines(d: Deps, all = false): string[] {
  const jobs = all ? runFiles(d.store.root).map(({ job }) => job) : activeJobs(d.store.root);
  return jobs.map((job) => {
    const elapsed = duration(Math.max(0, d.now() - job.startedAt));
    const where = job.session === undefined ? "pane=none" : `pane=${job.session}`;
    const outcome =
      job.superseded === true
        ? ` superseded error=${JSON.stringify(job.error ?? "")}`
        : job.state === "failed"
          ? ` stop=${job.stop ?? "failed"} error=${JSON.stringify(job.error ?? "")}`
          : job.state === "done"
            ? ` verdict=${job.verdict ?? "?"} receipt=${job.receipt ?? "?"}`
            : "";
    return (
      `REVIEW ${jobLabel(job)} ${job.state} ${elapsed} ${where} ` +
      `last=${JSON.stringify(job.lastLine ?? "no output yet")} job=${job.job}${outcome}`
    );
  });
}
