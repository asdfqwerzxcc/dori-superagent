// One fresh reviewer process for a review target: the executor, its throwaway checkout, the hook template, the
// deadline and idle guards, and the verdict scan. The caller owns the target and writes the receipt.

import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { prompt } from "./harness.ts";
import { loadReviewSettings, substitute, type ArgvTemplate } from "./hooks.ts";
import { Refusal } from "./refusal.ts";
import {
  execReview,
  reviewIdleFromEnv,
  reviewTimeoutFromEnv,
  timeoutReason,
  type ReviewTimeout,
} from "./review-exec.ts";
import { saveReviewOutput } from "./review-pr-receipt.ts";
import { argvLength, HOOK_ARGV_LIMIT, waitForReviewerExit, type ReviewOptions } from "./review-pr-support.ts";
import {
  cleanupReviewSandbox,
  REVIEWER_TOOLS,
  reviewerEnvironment,
  reviewSandbox,
  sweepReviewSandboxOrphans,
  type ReviewSandboxCleanup,
} from "./review-sandbox.ts";
import { unregisterLiveSandbox } from "./review-sandbox-live.ts";
import { ReviewExitError, ReviewNoVerdictError, ReviewTimeoutError } from "./review-stopped.ts";
import { scanVerdicts } from "./verdict.ts";
import type { ExecOptions } from "./runtime/exec.ts";

export type FreshSandbox = {
  readonly repo: string;
  readonly number?: number;
  readonly name?: string;
  readonly source?: string;
  /** Written to pr.md. */
  readonly pr: string;
  /** Written to pr.diff. */
  readonly diff: string;
  readonly projectDir?: string;
  /** Repository identity for the shared Cargo cache; defaults to `repo`. */
  readonly cacheKey?: string;
};

export type FreshReviewPlan = {
  readonly promptFile: "review.md" | "review-lane.md";
  readonly vars: Record<string, string>;
  readonly sandbox?: FreshSandbox;
  /** The reviewed checkout named in `{checkout}` when no sandbox is built (a hook runs on the host). */
  readonly checkout?: string;
};

export type FreshReviewSpec<T = void> = {
  readonly lockKey: string;
  readonly sha: string;
  readonly lockRefusal: string;
  readonly label: string;
  /** File-name id for diagnostics, e.g. the PR id or `lane_<key>`. */
  readonly outputId: string;
  readonly model?: string;
  /** Runs under the lock before anything can fail; clears an earlier receipt for this head/tip. */
  readonly onLocked?: () => void;
  readonly onHead?: (sha: string) => void;
  readonly prepare: () => Promise<FreshReviewPlan> | FreshReviewPlan;
  readonly onStopped?: (info: {
    readonly name: string;
    readonly out: ReviewTimeout;
    readonly diagnostic: string | undefined;
    readonly modelLabel: string;
  }) => void | Promise<void>;
  /**
   * Runs under the same review lock after the reviewer answers, so the post-review recheck and receipt write cannot
   * overlap another review; returns the caller's outcome.
   */
  readonly onResult: (result: FreshReviewResult) => Promise<T> | T;
};

export type FreshReviewResult = {
  readonly verdict: "CLEAR" | "BLOCK";
  readonly output: string;
  readonly model: string;
};

/** A hook receives the rendered prompt as `{text}` and the same variables the built-in prompt renders. */
const hookVars = (vars: Record<string, string>, text: string) => ({ ...vars, text });

/** Runs a fresh reviewer at `spec.sha`; `onResult` records the receipt and returns the caller's outcome under the lock. */
export async function runFreshReview<T = void>(
  d: Deps,
  spec: FreshReviewSpec<T>,
  opts: ReviewOptions = {},
): Promise<T> {
  const release = d.store.lockReceipt(spec.lockKey, spec.sha, d.now());
  if (!release) throw new Refusal(spec.lockRefusal);
  let sandbox: Awaited<ReturnType<typeof reviewSandbox>> | undefined;
  let reviewerPid: number | undefined;
  try {
    try {
      sweepReviewSandboxOrphans(d.store.root);
    } catch (e) {
      process.stderr.write(`dori: review sandbox orphan sweep failed: ${e instanceof Error ? e.message : String(e)}\n`);
    }
    spec.onLocked?.();
    const settings = loadReviewSettings(d.store.root);
    const hook: ArgvTemplate | undefined = settings.hooks.reviewCommand;
    spec.onHead?.(spec.sha);
    const plan = await spec.prepare();
    const projectDir = plan.sandbox?.projectDir ?? process.cwd();
    if (hook === undefined && plan.sandbox !== undefined)
      sandbox = await reviewSandbox(d, { ...plan.sandbox, sha: spec.sha, projectDir });
    // A failed GitHub-free environment would silently restore host credentials, so it is built only for the sandbox.
    const reviewerEnv =
      sandbox === undefined
        ? undefined
        : reviewerEnvironment(sandbox.dir, process.env, { cargoTargetDir: sandbox.cargoTargetDir });
    const progress = opts.onProgress ?? ((line: string) => process.stderr.write(`dori: ${line}\n`));
    if (sandbox !== undefined) {
      const note =
        sandbox.nodeModules === "linked"
          ? `review sandbox: node_modules linked from ${sandbox.nodeModulesFrom ?? projectDir}`
          : "review sandbox: no node_modules linked; the reviewer may run bun install --frozen-lockfile";
      progress(note);
    }
    const vars = {
      ...plan.vars,
      ...(plan.checkout === undefined
        ? {}
        : { checkout: sandbox === undefined ? plan.checkout : join(sandbox.dir, "repo") }),
    };
    const text = prompt(plan.promptFile, vars);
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
      ...(sandbox === undefined ? {} : { cwd: sandbox.dir }),
      ...(reviewerEnv === undefined ? {} : { env: reviewerEnv }),
      ...callbacks,
      ...(stdin === undefined ? {} : { stdin }),
      onSpawn: (p) => {
        reviewerPid = p.pid;
        opts.onSpawn?.(p.pid);
      },
    });
    let cmd: string;
    let argv: readonly string[];
    let stdin: string | undefined;
    if (hook !== undefined) {
      const parts = substitute(hook, hookVars(vars, text));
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
      argv = ["-p", "--no-session", "--tools", REVIEWER_TOOLS, ...(spec.model ? ["--model", spec.model] : []), "-"];
      stdin = text;
    }
    const limitMs = opts.timeoutMs ?? reviewTimeoutFromEnv();
    const idleMs = opts.idleMs ?? reviewIdleFromEnv();
    const deadlineAt = Date.now() + limitMs;
    const label = `${spec.label}`;
    const runReviewer = (name: string, runCmd: string, runArgv: readonly string[], runStdin?: string) =>
      execReview(d.exec, runCmd, runArgv, execOptions(runStdin), {
        timeoutMs: deadlineAt - Date.now(),
        idleMs,
        label: `${label} (${name})`,
        ...(opts.onProgress === undefined ? {} : { onProgress: opts.onProgress }),
        ...(opts.progressMs === undefined ? {} : { progressMs: opts.progressMs }),
      });
    const captured: string[] = [];
    const keep = (name: string, text: string): void => {
      if (text.trim() !== "") captured.push(`--- ${name} ---\n${text}`);
    };
    const stoppedModel = hook !== undefined ? "hook" : (spec.model ?? "default");
    const timeoutError = async (name: string, out: ReviewTimeout): Promise<Error> => {
      const current = [out.stdout, out.stderr].filter((text) => text.trim() !== "").join("\n");
      const partial = [...captured, ...(current === "" ? [] : [`--- ${name} (timed out) ---\n${current}`])].join("\n");
      const diagnostic =
        partial === "" ? undefined : saveReviewOutput(d, spec.outputId, spec.sha, partial, "timeout", true);
      await spec.onStopped?.({ name, out, diagnostic, modelLabel: stoppedModel });
      const saved = diagnostic === undefined ? "" : `; partial output saved to ${diagnostic}`;
      const orphan =
        out.killed || out.exited || out.pid === undefined ? "" : `; reviewer pid ${out.pid} may still be running`;
      const message = `${timeoutReason(name, out, limitMs, deadlineAt - Date.now())}${saved}${orphan}`;
      return new ReviewTimeoutError(message, diagnostic, out);
    };
    const primary = await runReviewer("primary reviewer", cmd, argv, stdin);
    if (primary.kind === "timeout") throw await timeoutError("primary reviewer", primary);
    const res = primary.result;
    keep("primary reviewer", [res.stdout, res.stderr].filter((text) => text.trim() !== "").join("\n"));
    const scanFirst = scanVerdicts(res.stdout);
    // A reviewer that cannot answer is a provider problem, not a verdict: retry once on the configured fallback so a
    // disabled or saturated primary never turns into a silent "no receipt" failure.
    const fallback = hook === undefined ? settings.fallbackModel : undefined;
    const fallbackName = `fallback reviewer (${fallback ?? "none"})`;
    const retryRun =
      scanFirst.kind === "none" && fallback !== undefined && fallback !== spec.model
        ? await runReviewer(
            fallbackName,
            d.agentCmd,
            ["-p", "--no-session", "--tools", REVIEWER_TOOLS, "--model", fallback, "-"],
            text,
          ).catch(() => undefined)
        : undefined;
    if (retryRun?.kind === "timeout") throw await timeoutError(fallbackName, retryRun);
    const retry = retryRun?.kind === "exit" ? retryRun.result : undefined;
    const answered = retry ?? res;
    const out = retry ? `${res.stdout}\n${retry.stdout}` : res.stdout;
    const scan = scanVerdicts(answered.stdout);
    if (answered.code !== 0 || scan.kind !== "verdict") {
      const diagnostic = saveReviewOutput(d, spec.outputId, spec.sha, out, "noverdict");
      const reason =
        answered.code !== 0
          ? `reviewer exited ${answered.code}${answered.stderr.trim() ? `: ${answered.stderr.trim()}` : ""}`
          : "reviewer printed no VERDICT line as its last non-empty line";
      const message = `${reason}; no receipt written; reviewer output saved to ${diagnostic}`;
      throw answered.code === 0 ? new ReviewNoVerdictError(message) : new ReviewExitError(message);
    }
    const modelLabel = hook !== undefined ? "hook" : retry ? `${fallback} (fallback)` : (spec.model ?? "default");
    return await spec.onResult({ verdict: scan.verdict, output: answered.stdout, model: modelLabel });
  } finally {
    await waitForReviewerExit(d, reviewerPid);
    if (sandbox !== undefined) {
      unregisterLiveSandbox(d.store.root, sandbox.dir);
      let cleanup: ReviewSandboxCleanup;
      try {
        cleanup =
          opts.cleanupSandbox?.(d.store.root, sandbox.dir, spec.lockKey) ??
          cleanupReviewSandbox(d.store.root, sandbox.dir, spec.lockKey);
      } catch (e) {
        cleanup = { removed: false, path: sandbox.dir, error: e instanceof Error ? e.message : String(e) };
      }
      const progress = opts.onProgress ?? ((line: string) => process.stderr.write(`dori: ${line}\n`));
      if (!cleanup.removed)
        progress(
          `dori: review sandbox cleanup deferred for ${spec.lockKey}: ${cleanup.path} (${cleanup.error ?? "unknown error"})`,
        );
    }
    release();
  }
}
