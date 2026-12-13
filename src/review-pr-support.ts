import { pidAlive } from "./process-identity.ts";
import type { Deps } from "./harness.ts";
import type { ReviewSandboxCleanup } from "./review-sandbox.ts";

/** Windows caps one CreateProcess command line near 32,767 chars; leave room for the executable and its flags. */
export const HOOK_ARGV_LIMIT = 30_000;
const REVIEWER_EXIT_WAIT_MS = 2_000;

export const argvLength = (argv: readonly string[]): number => argv.reduce((total, part) => total + part.length + 1, 0);

export async function waitForReviewerExit(d: Deps, pid: number | undefined): Promise<void> {
  if (pid === undefined || !pidAlive(pid)) return;
  const sleep = d.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = Date.now() + REVIEWER_EXIT_WAIT_MS;
  while (pidAlive(pid) && Date.now() < deadline) await sleep(50);
}

/** One chunk of a reviewer's output as it arrives; the background worker records it as progress. */
export type ReviewOutput = { readonly stream: "stdout" | "stderr"; readonly chunk: string };
export type ReviewOptions = {
  readonly onOutput?: (out: ReviewOutput) => void;
  readonly onHead?: (sha: string) => void;
  readonly onProgress?: (line: string) => void;
  readonly timeoutMs?: number;
  readonly idleMs?: number;
  readonly progressMs?: number;
  readonly onSpawn?: (pid: number | undefined) => void;
  readonly cleanupSandbox?: (root: string, dir: string, job: string) => ReviewSandboxCleanup;
};
