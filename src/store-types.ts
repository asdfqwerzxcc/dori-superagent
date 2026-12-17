import type { Family } from "./prompt-families.ts";
import type { SessionRef } from "./runtime/types.ts";

export type LaneStatus = "working" | "waiting" | "ready" | "done" | "lost" | "dropped";

/**
 * One lane record. `sessionRef` is the session it runs in, on whichever runtime opened it; `paneId`/`tabId` are written
 * beside it (the ref's id and container) so an older binary still reads the file. `migratedFrom`: the sessions it ran in
 * before a `dori migrate`. `migration`: a handover is in progress, and the duty loop leaves the record alone.
 * `sessionPath`: the agent's own session file, when its command records one; `dori migrate --resume` needs it.
 * `repo`/`baseSha`/`tipSha`: the main checkout the lane lands in, the commit it started from and the commit the review
 * gate pins. `worktree`: the lane's own checkout, created at start under `<home>/worktrees/<key>`; the lane commits
 * there and `laneRepo` prefers it. A lane without a repository has neither. A lane from before the gate has no base,
 * and `dori review --lane` refuses it rather than guessing one. `model`/`category`: what `dori start` was given; they
 * select the prompt family addendum. `addendum`: the family file actually injected at start (absent when the tune was
 * skipped); `scripts/family-metric.ts` groups tuned lanes by it.
 */
export type Lane = {
  key: string;
  sessionRef: SessionRef;
  migratedFrom?: SessionRef[];
  migration?: true;
  sessionPath?: string;
  paneId: string;
  tabId: string;
  brief: string;
  cwd: string;
  /** The hc machine a remote lane runs on (`dori start --on`); its sessionRef id is `<machine>/tN` and `cwd` is a path on that machine. Absent on local lanes, which keep their worktree. */
  machine?: string;
  worktree?: string;
  /** The backlog item this lane serves, so closing the lane closes the item even when their keys differ. */
  item?: string;
  repo?: string;
  baseSha?: string;
  tipSha?: string;
  model?: string;
  category?: string;
  addendum?: Family;
  status: LaneStatus;
  createdAt: number;
  lastActivityAt: number;
  nudges: number;
  /** Set when the duty loop demoted this lane for inactivity, so it keeps the nudge/escalation path. */
  demotedAt?: number;
  /** A pane stuck in `blocked` or `error`: when that stall was first seen, and whether the lead has been told. */
  blockedSince?: number;
  blockedAlerted?: boolean;
  /** The provider failure the duty loop read off a waiting lane's pane, with the one-line signal it reported. */
  failure?: { at: number; text: string };
  final?: { text: string; evidence: string[]; at: number };
  /** The last pane output and checkout signature the duty loop saw, for demoting a stale `working` record. */
  watch?: LaneWatch;
  /** The lane's newest omo transcript file and its last write time (mtime) read by the duty loop. */
  transcriptPath?: string;
  lastTranscriptAt?: number;
  /** Wedge evidence clock: the pane turn state the duty loop last saw and when it last changed. */
  wedge?: LaneWedge;
  /** The remote report file's digest the duty loop already recorded, so one file is recorded once. */
  remoteReport?: { digest: string; at: number };
  /** Since when the duty loop could read neither the pane nor a file stamp, and whether the lead has been told. */
  blindSince?: number;
  blindAlerted?: boolean;
  log: {
    at: number;
    kind:
      | "start"
      | "report"
      | "ready"
      | "nudge"
      | "stuck"
      | "note"
      | "demoted"
      | "wedged"
      | "done"
      | "lost"
      | "lost-reminder"
      | "lost-after-ready"
      | "dropped";
    text: string;
  }[];
};

/** `at`: when the current output/files snapshot was first seen; hashes, so the lane record stays small. */
export type LaneWatch = { at: number; screen?: string; files?: string };

/** Wedge clock: `movedAt` is when the pane's screen/turn last changed; `alertedAt` is set once the lead was told. */
export type LaneWedge = { movedAt: number; screen?: string; turn?: number; alertedAt?: number };

/** The sessions `dori up` opens; roles.json maps each to a ref string (a bare herdr pane id, or `hc:t7`). */
export type Role = "lead" | "duty" | "duty-loop" | "hourly-loop";

/** The evidence a failed attempt was confirmed against, so its retry can tell a late first copy from none at all. */
export type ConfirmBaseline = {
  readonly evidence: "transcript" | "pane";
  /** The body's needles, normalized, as the attempt searched for them. */
  readonly needles: readonly string[];
  /** The count they had before that attempt's inject. */
  readonly count: number;
};

/**
 * A delivery that failed after the message may have reached the pane (#89). `typed`: the text is in the pane's input
 * and only Enter is retried; `agent` and `pgid` record which agent it was typed into (#108, see AgentIdentity).
 * `retry`: the runtime accepted an inject no evidence shows as a turn yet, so it is typed once more and held if that
 * fails too. `sending`: written before the inject and reconciled by the next flush when this one died before it could
 * finalize the attempt. `ambiguous`: it may or may not have arrived; it is held, never resent automatically.
 */
export type DeliveryAttempt = {
  at: number;
  state: "typed" | "retry" | "sending" | "ambiguous";
  detail?: string;
  agent?: string;
  pgid?: number;
  baseline?: ConfirmBaseline;
  /** Hand-offs of this body to the runtime so far: 1 = its first attempt, 2 = the one retry the budget allows. */
  tries?: number;
  /** The notice this held batch still owes the lead; cleared once it went out. A flush that dies between the send
   * and the clear repeats the same text on the next flush (at-least-once), never drops it. */
  notice?: { readonly text: string };
};

/** A flush lock from another host (or an unreadable one) older than this is taken over; on this host only a dead pid frees it (#108). */
export const INBOX_LOCK_STALE_MS = 60_000;

/** A review or merge lock from another host (or an unreadable one) older than this is taken over; a live pid on this host keeps it. */
export const HEAD_LOCK_STALE_MS = 60 * 60_000;

export type QueuedMessage = { at: number; from: string; text: string; attempt?: DeliveryAttempt };

export type ReviewReceipt = {
  pr: string;
  sha: string;
  verdict: "CLEAR" | "BLOCK";
  model: string;
  at: number;
  summary: string;
};

/** A reviewer's answer to one lane diff. New receipts write `CLEAR` or `BLOCK`; `reviewer_timeout`, `reviewer_empty`
 * and `review_partial` are legacy failures an older built-in reviewer wrote, and the `done` gate still refuses them
 * rather than treating a missing answer as pending. */
export type LaneVerdict = "CLEAR" | "BLOCK" | "reviewer_timeout" | "reviewer_empty" | "review_partial";

/** Where one chunk of a chunked review stands; `not run` means the job budget ran out before it was attempted. */
export type LaneChunkState = "pending" | "running" | "CLEAR" | "BLOCK" | "timed out" | "empty" | "failed" | "not run";

/** One row of a chunked lane receipt: enough to tell what was reviewed, by which model, and how it ended. */
export type LaneChunkReceipt = {
  label: string;
  paths: readonly string[];
  bytes: number;
  lines: number;
  state: LaneChunkState;
  model?: string;
  durationMs?: number;
  reused?: true;
  /** True when the primary was known to be unusable while this chunk used the fallback (skipped, or retried after its failure). */
  primaryDown?: true;
  note?: string;
};

/** The CI waiver a landing took: the verbatim reason the check gate's no-checks answer was accepted, when, and the PR. */
export type LaneWaiver = { readonly text: string; readonly at: number; readonly pr: string };

/** The verdict a reviewer gave one lane diff: `receipts/lane_<key>@<tip>.json`. */
export type LaneReceipt = {
  lane: string;
  verdict: LaneVerdict;
  base: string;
  tip: string;
  /** `git patch-id --stable` of `base..tip`; an older receipt with this id still covers a rebased tip. */
  patchId?: string;
  /** `git patch-id --verbatim`: the same identity with whitespace significant, so a whitespace-only edit never reuses it. */
  contentId?: string;
  /** The saved review diff this verdict rested on; different from `tip` when a rebase moved only the SHA. */
  reviewedTip?: string;
  /** The base the saved diff at `reviewedTip` was generated from, so a later attestation can still verify that file. */
  reviewedBase?: string;
  brief: string;
  reviewer: string;
  at: number;
  summary: string;
  /** The report, task id or path the reviewer's verdict rested on. */
  evidence?: readonly string[];
  /** Every chunk of a legacy chunked review; new receipts never carry it. */
  chunks?: readonly LaneChunkReceipt[];
  /** The lock epoch (acquisition time) an older chunked review stamped on this receipt. */
  writerAt?: number;
  /** Set at merge time when `dori merge --waiver` landed the lane: the receipt keeps CLEAR, the landing records why. */
  waiver?: LaneWaiver;
};

export type ItemStatus = "open" | "running" | "done" | "dropped";

/** One backlog entry. Its id is the lane key the hourly loop starts it under. */
export type Item = {
  id: string;
  title: string;
  brief: string;
  cwd: string;
  /** Checkout the work belongs to, from `--repo` or the brief's `repo:` front-matter; absent means the default. */
  repo?: string;
  priority: number;
  status: ItemStatus;
  decision?: string;
  askedAt?: number;
  remindedAt?: number;
  attempts: number;
  startFailures?: number;
  source?: string;
  createdAt: number;
  updatedAt: number;
  log: { at: number; kind: "add" | "start" | "reopen" | "done" | "drop" | "ask" | "remind" | "decide"; text: string }[];
};

export type HostLoad = { load1: number; cores: number; memFreePct: number; memFreeMb: number };

export type LoopRun = {
  at: number;
  skipped?: string;
  status?: {
    lanes: number;
    maxLanes: number;
    adhoc: string[];
    /** LOST lanes, with how long ago each was recorded lost; they are not open, but they are not closed either. */
    lost?: { key: string; hours: number }[];
    items: { open: number; decide: number; running: number };
    host: HostLoad;
  };
  synced: string[];
  findings: string[];
  started: string[];
  held: string[];
  asked: string[];
  /** What a memory hold closed or cleaned, with the memory recovered; absent on records written before this existed. */
  reclaimed?: string[];
};

export const KEEP_RUNS = 168;
export const KEY_RE = /^[a-z][a-z0-9-]{1,40}$/;
/** Role names are send targets, and resolveTarget tries roles first, so a lane with one of these keys could never be reached. */
export const RESERVED_KEYS: readonly Role[] = ["lead", "duty", "duty-loop", "hourly-loop"];
/** Refusal text for a reserved lane key, or undefined. Keys are lowercase-only (KEY_RE), so the exact match is the whole check. */
export const reservedKey = (key: string): string | undefined =>
  (RESERVED_KEYS as readonly string[]).includes(key) ? `lane key "${key}" is reserved for the ${key} role` : undefined;
