// The built-in PR reviewer: one fresh non-interactive reviewer pinned to the PR head, its verdict written as a
// receipt. Kept out of the merge gate so the gate stays a rule module and this stays the process that feeds it.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gh, headSha, parsePr } from "./gate.ts";
import { prompt, type Deps } from "./harness.ts";
import { loadHooks, loadReviewSettings, substitute } from "./hooks.ts";
import { laneRepo } from "./lane-repo.ts";
import { savedDiffBase } from "./lane-review-binding.ts";
import { Refusal } from "./refusal.ts";
import { execReview, reviewTimeoutFromEnv, timeoutReason, type ReviewTimeout } from "./review-exec.ts";
import { capBrief, capReviewText, laneContract, reviewTextPath, summarizeReview } from "./review-text.ts";
import type { ExecOptions } from "./runtime/exec.ts";
import { scanVerdicts } from "./verdict.ts";
import { CEILING_VARS } from "./worker-limits.ts";

/** Windows caps one CreateProcess command line near 32,767 chars; leave room for the executable and its flags. */
const HOOK_ARGV_LIMIT = 30_000;
const LANE_BRANCH_RE = /^lane\/([a-z][a-z0-9-]{1,40})$/;

/** A timeout with its outcome, so a failed kill is retried and the row names the kept partial-output file. */
export class ReviewTimeoutError extends Error {
  constructor(
    message: string,
    readonly diagnostic: string | undefined,
    readonly outcome: ReviewTimeout,
  ) {
    super(message);
  }
}

type LaneReview = {
  readonly key: string;
  readonly base: string;
  readonly brief: string;
  readonly diff: string;
  readonly diffPath: string;
  readonly checkout: string;
};

/**
 * A lane PR is reviewed from the saved lane diff and the lane's brief — the artifact and contract that `--attest`
 * binds — instead of the server-rendered PR diff. A PR that is not a lane branch, or whose head has no saved diff,
 * returns undefined and is reviewed as an ordinary PR.
 */
async function laneReview(d: Deps, view: Record<string, unknown>, sha: string): Promise<LaneReview | undefined> {
  const key = LANE_BRANCH_RE.exec(String(view["headRefName"] ?? ""))?.[1];
  if (key === undefined) return undefined;
  const lane = d.store.lane(key);
  if (lane === undefined) return undefined;
  const diffPath = d.store.laneDiffPath(key, sha);
  let diff: string;
  try {
    diff = readFileSync(diffPath, "utf8");
  } catch {
    return undefined;
  }
  let brief: string;
  try {
    brief = readFileSync(lane.brief, "utf8").trim();
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`lane ${key}: cannot read its brief at ${lane.brief} (${why}); the reviewer needs the contract`);
  }
  const repo = laneRepo(lane);
  const base = (await savedDiffBase(d, lane, repo, sha)) ?? "unknown";
  return { key, base, brief: capBrief(laneContract(brief)), diff, diffPath, checkout: repo };
}

const argvLength = (argv: readonly string[]): number => argv.reduce((total, part) => total + part.length + 1, 0);

/** One chunk of a reviewer's output as it arrives; the background worker records it as progress. */
export type ReviewOutput = { readonly stream: "stdout" | "stderr"; readonly chunk: string };
export type ReviewOptions = {
  readonly onOutput?: (out: ReviewOutput) => void;
  readonly onHead?: (sha: string) => void;
  /** A line while the reviewer is still running; defaults to stderr so a foreground review is never silent. */
  readonly onProgress?: (line: string) => void;
  /** Overrides the 10-minute reviewer deadline (tests and a deliberately longer hook). */
  readonly timeoutMs?: number;
  /** Overrides the 30-second cadence of progress lines. */
  readonly progressMs?: number;
  /** The reviewer process as it spawns, so the background worker can record it for a dead-worker cleanup. */
  readonly onSpawn?: (pid: number | undefined) => void;
};

/** Runs a fresh, non-interactive reviewer session pinned to the PR head and records its verdict as a receipt. */
export async function review(
  d: Deps,
  prId: string,
  model?: string,
  opts: ReviewOptions = {},
): Promise<{ verdict: "CLEAR" | "BLOCK"; sha: string }> {
  const pr = parsePr(prId);
  const sha = await headSha(d, pr);
  const release = d.store.lockReceipt(pr.id, sha, d.now());
  if (!release) throw new Refusal(`a review or merge is already in progress at head ${sha.slice(0, 12)}`);
  try {
    // Clear first: an in-flight, interrupted or failed attempt at this head must never stay merge-eligible.
    d.store.clearReceipt(pr.id, sha);
    // hooks.reviewCommand replaces the built-in reviewer; it must print a VERDICT line like the built-in one.
    const hook = loadHooks(d.store.root).reviewCommand;
    opts.onHead?.(sha);
    const view = JSON.parse(
      await gh(d, ["pr", "view", String(pr.number), "--repo", pr.repo, "--json", "title,body,headRefName"]),
    );
    const lane = await laneReview(d, view, sha);
    const diff = lane === undefined ? await gh(d, ["pr", "diff", String(pr.number), "--repo", pr.repo]) : "";
    const vars = {
      pr: pr.id,
      repo: pr.repo,
      number: String(pr.number),
      sha,
      title: `${String(view.title ?? "")}\n\n${String(view.body ?? "")}`.trim(),
      diff: lane?.diff ?? diff,
      ...CEILING_VARS,
      ...(lane === undefined
        ? {}
        : {
            key: lane.key,
            base: lane.base,
            tip: sha,
            brief: lane.brief,
            diffPath: lane.diffPath,
            checkout: lane.checkout,
          }),
    };
    const text = prompt(lane === undefined ? "review.md" : "review-lane.md", vars);
    const callbacks =
      opts.onOutput === undefined
        ? undefined
        : {
            onStdout: (chunk: string) => opts.onOutput?.({ stream: "stdout", chunk }),
            onStderr: (chunk: string) => opts.onOutput?.({ stream: "stderr", chunk }),
          };
    // The reviewer runs in its own process group so a POSIX deadline kill reaches its children too; Windows keeps the
    // hidden child and uses taskkill /T.
    const execOptions = (stdin?: string): ExecOptions => ({
      group: true,
      ...(callbacks ?? {}),
      ...(stdin === undefined ? {} : { stdin }),
      ...(opts.onSpawn === undefined ? {} : { onSpawn: (p) => opts.onSpawn?.(p.pid) }),
    });
    let cmd: string;
    let argv: readonly string[];
    let stdin: string | undefined;
    if (hook !== undefined) {
      const parts = substitute(hook, { ...vars, text });
      const length = argvLength(parts);
      if (length > HOOK_ARGV_LIMIT)
        throw new Error(
          `hooks.reviewCommand argv is ${length} chars (limit ${HOOK_ARGV_LIMIT}); shorten the hook template instead of ` +
            `putting {text} or {diff} in argv`,
        );
      const [hookCmd, ...hookArgv] = parts;
      cmd = hookCmd ?? d.agentCmd;
      argv = hookArgv;
    } else {
      // `-` makes omo prepend stdin to the prompt, so a large diff never has to fit in the OS argv.
      cmd = d.agentCmd;
      argv = ["-p", "--no-session", "-nt", ...(model ? ["--model", model] : []), "-"];
      stdin = text;
    }
    const limitMs = opts.timeoutMs ?? reviewTimeoutFromEnv();
    const deadlineAt = Date.now() + limitMs;
    const label = `review ${pr.id} at ${sha.slice(0, 12)}`;
    const runReviewer = (name: string, runCmd: string, runArgv: readonly string[], runStdin?: string) =>
      execReview(d.exec, runCmd, runArgv, execOptions(runStdin), {
        timeoutMs: deadlineAt - Date.now(),
        label: `${label} (${name})`,
        ...(opts.onProgress === undefined ? {} : { onProgress: opts.onProgress }),
        ...(opts.progressMs === undefined ? {} : { progressMs: opts.progressMs }),
      });
    const captured: string[] = [];
    const keep = (name: string, text: string): void => {
      if (text.trim() !== "") captured.push(`--- ${name} ---\n${text}`);
    };
    const saveOutput = (text: string, suffix: string, full = false): string => {
      const name = `${pr.id.replaceAll("/", "__").replace("#", "_")}@${sha}-${randomUUID()}.${suffix}.txt`;
      const path = join(d.store.root, "receipts", name);
      const body = full ? capReviewText(text) : text.split(/\r?\n/).slice(-200).join("\n");
      writeFileSync(path, body, { flag: "wx", mode: 0o600 });
      return path;
    };
    const timeoutError = (name: string, out: ReviewTimeout): Error => {
      const current = [out.stdout, out.stderr].filter((text) => text.trim() !== "").join("\n");
      const partial = [...captured, ...(current === "" ? [] : [`--- ${name} (timed out) ---\n${current}`])].join("\n");
      const diagnostic = partial === "" ? undefined : saveOutput(partial, "timeout", true);
      const saved = diagnostic === undefined ? "" : `; partial output saved to ${diagnostic}`;
      const orphan =
        out.killed || out.exited || out.pid === undefined ? "" : `; reviewer pid ${out.pid} may still be running`;
      const message = `${timeoutReason(name, out, limitMs, deadlineAt - Date.now())}${saved}${orphan}`;
      return new ReviewTimeoutError(message, diagnostic, out);
    };
    const primary = await runReviewer("primary reviewer", cmd, argv, stdin);
    if (primary.kind === "timeout") throw timeoutError("primary reviewer", primary);
    const res = primary.result;
    keep("primary reviewer", [res.stdout, res.stderr].filter((text) => text.trim() !== "").join("\n"));
    const scanFirst = scanVerdicts(res.stdout);
    // A reviewer that cannot answer is a provider problem, not a verdict: retry once on the configured fallback so a
    // disabled or saturated primary never turns into a silent "no receipt" failure.
    const fallback = hook === undefined ? loadReviewSettings(d.store.root).fallbackModel : undefined;
    const fallbackName = `fallback reviewer (${fallback ?? "none"})`;
    const retryRun =
      scanFirst.kind === "none" && fallback !== undefined && fallback !== model
        ? await runReviewer(fallbackName, d.agentCmd, ["-p", "--no-session", "--model", fallback, "-"], text).catch(
            () => undefined,
          )
        : undefined;
    if (retryRun?.kind === "timeout") throw timeoutError(fallbackName, retryRun);
    const retry = retryRun?.kind === "exit" ? retryRun.result : undefined;
    const answered = retry ?? res;
    const out = retry ? `${res.stdout}\n${retry.stdout}` : res.stdout;
    const scan = scanVerdicts(answered.stdout);
    if (answered.code !== 0 || scan.kind !== "verdict") {
      const diagnostic = saveOutput(out, "noverdict");
      const reason =
        answered.code !== 0
          ? `reviewer exited ${answered.code}${answered.stderr.trim() ? `: ${answered.stderr.trim()}` : ""}`
          : scan.kind === "ambiguous"
            ? `reviewer printed conflicting verdicts (${scan.values.join(" and ")})`
            : "reviewer printed no VERDICT line";
      throw new Error(`${reason}; no receipt written; reviewer output saved to ${diagnostic}`);
    }
    const verdict = scan.verdict;
    const full = answered.stdout;
    const reviewPath = reviewTextPath(d.store.root, pr.id, sha);
    try {
      mkdirSync(join(d.store.root, "receipts"), { recursive: true });
      writeFileSync(reviewPath, capReviewText(full), { mode: 0o600 });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      process.stderr.write(`dori: could not save the full reviewer output to ${reviewPath} (${why})\n`);
    }
    d.store.saveReceipt({
      pr: pr.id,
      sha,
      verdict,
      model: hook ? "hook" : retry ? `${fallback} (fallback)` : (model ?? "default"),
      at: d.now(),
      summary: summarizeReview(full),
    });
    d.usage.record({ name: "dori.review_completed", verdict });
    return { verdict, sha };
  } finally {
    release();
  }
}
