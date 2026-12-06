// A review's record: what is under review, which pane carries it, where its prompt and diff live, and the last screen
// row duty read. One reviewer runs as a session like a lane; duty watches the pane, takes the verdict line, writes the
// receipt and closes the pane. Nothing here spawns a process.

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPrId } from "./gate.ts";
import { memoryLow } from "./host.ts";
import { readJson, writeJson } from "./json-file.ts";
import type { HostLoad } from "./store-types.ts";
import { REVIEW_CEILING } from "./worker-limits.ts";

/** Rough private memory one reviewer session holds; it sizes how many reviews may run at once, and nothing else. */
export const REVIEW_MEM_MB = 500;
/** The review ceiling in wall clock: duty tells the lead once when it is reached, and never stops the run for age. */
export const REVIEW_SLOW_MS = REVIEW_CEILING.wallMinutes * 60 * 1000;
/** A reviewer pane that shows no new output for this long is stalled, not merely slow. */
export const REVIEW_STALL_MS = 30 * 60_000;
/** A session that never reports a pane within this window is a failed launch, not a slow review. */
export const REVIEW_LAUNCH_MS = 60_000;
/** How many close attempts before a pane is marked closed regardless, so a dead runtime cannot retry forever. */
export const REVIEW_CLOSE_ATTEMPTS = 3;

export const JOB_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const STATES = new Set<ReviewState>(["starting", "reviewing", "done", "failed"]);

/** `starting` until the pane is up, `reviewing` while it works, then one terminal state. */
export type ReviewState = "starting" | "reviewing" | "done" | "failed";

/**
 * One review session. Exactly one of `pr` (a GitHub pull request) and `lane` (a lane's own tip) says what is reviewed;
 * `sha` pins the commit, and `dir` holds prompt.md, pr.diff and the verdict.txt the reviewer writes.
 */
export type ReviewRunJob = {
  readonly job: string;
  readonly pr?: string;
  readonly lane?: string;
  readonly sha: string;
  /** The lane base the saved diff was generated from, when this reviews a lane. */
  readonly base?: string;
  readonly state: ReviewState;
  readonly startedAt: number;
  readonly dir: string;
  readonly prompt: string;
  /** The diff the verdict rests on: the saved lane diff, or pr.diff inside `dir` for a PR. */
  readonly diffPath?: string;
  readonly model?: string;
  /** The pane's ref string (`herdr:w12:pX`), so a later duty pass can reach and close it. */
  readonly session?: string;
  readonly lastLine?: string;
  /** Where this reviewer writes its `verdict.txt`, when that is not the review directory (its own checkout). */
  readonly verdictAt?: string;
  /** The screen at its last changed read, so progress is "the screen moved", never a clock. */
  readonly screen?: string;
  readonly lastOutputAt?: number;
  readonly verdict?: "CLEAR" | "BLOCK";
  readonly receipt?: string;
  readonly error?: string;
  readonly stop?: "reviewer_timeout" | "reviewer_dead";
  /** A newer job replaced this one (a restart or a moved tip): it is terminal like a failure, but never retried or announced. */
  readonly superseded?: true;
  /** 1 on the job a failed review opened in its place; a retry is always a new session, never a resumed one. */
  readonly retries?: number;
  /** The failed job whose one retry this is. */
  readonly fromJob?: string;
  /** The job this failed review opened as its single retry, so only one is ever opened. */
  readonly retryJob?: string;
  readonly finishedAt?: number;
  readonly slowNotifiedAt?: number;
  readonly announcedAt?: number;
  readonly closedAt?: number;
  readonly closeAttempts?: number;
  readonly closeError?: string;
};

export const runsDir = (root: string): string => join(root, "state", "reviews", "jobs");
export const reviewDir = (root: string, job: string): string => join(root, "state", "reviews", job);
export const runPath = (root: string, job: string): string => join(runsDir(root), `${job}.json`);

/** What a human calls the thing under review: the PR id, or `lane <key>`. */
export const jobLabel = (job: ReviewRunJob): string => job.pr ?? `lane ${job.lane ?? "?"}`;

const optionalString = (value: unknown): boolean => value === undefined || typeof value === "string";
const optionalNumber = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isFinite(value));

/** A record must hold a review this code may act on; anything else is dropped like a corrupt queue record. */
function validRunJob(job: ReviewRunJob): boolean {
  if (typeof job.job !== "string" || !JOB_RE.test(job.job)) return false;
  if (typeof job.sha !== "string" || !/^[0-9a-f]{7,64}$/.test(job.sha)) return false;
  if ((job.pr === undefined) === (job.lane === undefined)) return false;
  if (job.pr !== undefined && !isPrId(job.pr)) return false;
  if (typeof job.dir !== "string" || typeof job.prompt !== "string") return false;
  if (!Number.isFinite(job.startedAt) || !STATES.has(job.state)) return false;
  return (
    optionalString(job.base) &&
    optionalString(job.diffPath) &&
    optionalString(job.model) &&
    optionalString(job.session) &&
    optionalString(job.lastLine) &&
    optionalString(job.verdictAt) &&
    optionalString(job.screen) &&
    optionalString(job.receipt) &&
    optionalString(job.error) &&
    optionalString(job.fromJob) &&
    optionalString(job.retryJob) &&
    optionalString(job.closeError) &&
    (job.verdict === undefined || job.verdict === "CLEAR" || job.verdict === "BLOCK") &&
    (job.stop === undefined || job.stop === "reviewer_timeout" || job.stop === "reviewer_dead") &&
    (job.superseded === undefined || job.superseded === true) &&
    optionalNumber(job.lastOutputAt) &&
    optionalNumber(job.retries) &&
    optionalNumber(job.finishedAt) &&
    optionalNumber(job.slowNotifiedAt) &&
    optionalNumber(job.announcedAt) &&
    optionalNumber(job.closedAt) &&
    optionalNumber(job.closeAttempts)
  );
}

export const readRunJob = (path: string): ReviewRunJob | undefined => {
  try {
    const job = readJson<ReviewRunJob>(path);
    return job !== undefined && validRunJob(job) ? job : undefined;
  } catch {
    return undefined;
  }
};

export const writeRunJob = (root: string, job: ReviewRunJob): void => {
  const path = runPath(root, job.job);
  mkdirSync(dirname(path), { recursive: true });
  writeJson(path, job);
};

/** Every readable job, oldest first. The file name and the record's own id must agree. */
export function runFiles(root: string): { path: string; job: ReviewRunJob }[] {
  let names: string[];
  try {
    names = readdirSync(runsDir(root)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .flatMap((name) => {
      const path = join(runsDir(root), name);
      const job = readRunJob(path);
      return job === undefined || name !== `${job.job}.json` ? [] : [{ path, job }];
    })
    .sort((a, b) => a.job.startedAt - b.job.startedAt || a.job.job.localeCompare(b.job.job));
}

export const activeJobs = (root: string): ReviewRunJob[] =>
  runFiles(root)
    .map(({ job }) => job)
    .filter((job) => job.state === "starting" || job.state === "reviewing");

/** The open review of one lane, if any: what `dori review --lane` reports instead of doubling the cost. */
export const laneJob = (root: string, lane: string): ReviewRunJob | undefined =>
  activeJobs(root).find((job) => job.lane === lane);

/** The open review of one PR head, if any. */
export const prJob = (root: string, pr: string, sha: string): ReviewRunJob | undefined =>
  activeJobs(root).find((job) => job.pr === pr && job.sha === sha);

/**
 * How many reviewer sessions this host may run at once: free memory divided by one reviewer's private footprint, and
 * zero when free memory is already below the floor every agent shares. Nothing in this decision reads a clock.
 */
export const reviewCapacity = (host: HostLoad): number =>
  memoryLow(host) ? 0 : Math.max(0, Math.floor(host.memFreeMb / REVIEW_MEM_MB));

export const firstLine = (e: unknown): string => {
  const text = e instanceof Error ? e.message : String(e);
  const line = text.split("\n")[0] ?? text;
  return line.length > 240 ? `${line.slice(0, 240)}...` : line;
};

export const duration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${total % 60}s`;
  return `${total}s`;
};

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

export const cleanScreen = (chunk: string): string => chunk.replace(ANSI_RE, "");

/** The last non-empty row of a screen: the closest thing a supervised reviewer has to "last tool call". */
export function lastNonEmptyLine(chunk: string): string | undefined {
  const line = cleanScreen(chunk)
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .at(-1);
  return line === undefined ? undefined : line.length > 200 ? `${line.slice(0, 200)}...` : line;
}

export const progressOf = (job: ReviewRunJob, now: number = Date.now()): string => {
  const age = job.lastOutputAt === undefined ? "no output yet" : `last output ${duration(now - job.lastOutputAt)} ago`;
  const seen = job.lastLine === undefined ? "" : `; last line ${JSON.stringify(job.lastLine)}`;
  return `${age}${seen}`;
};

/** `o/r#7` -> `o-r-7-<suffix>`: a file name, never a path. */
export function reviewRunId(pr: string): string {
  const slug = pr
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${slug}-${randomUUID().slice(0, 8)}`;
}
