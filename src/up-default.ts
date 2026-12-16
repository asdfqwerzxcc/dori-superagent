import { homedir } from "node:os";
import { join } from "node:path";
import { ensureUpCwd } from "./lead-session.ts";
import { isSame } from "./omo-guards.ts";
import { isOmoConfigRefusal } from "./omo-effective.ts";
import { type Exec, type ExecResult, spawnExec } from "./runtime/exec.ts";

const detailOf = (result: ExecResult): string =>
  (
    result.stdout
      .trim()
      .split("\n")
      .find((line) => line.startsWith("UP ")) ??
    result.stderr.trim().split("\n")[0] ??
    ""
  ).slice(0, 220);

/**
 * Runs `dori up --cwd <recorded lead cwd>` for ensure-up; when that cwd is refused only because omo's effective
 * formatOnMutation config is enabled, retries once with home (the documented protected recovery cwd) instead of
 * retrying the same refusing cwd forever.
 */
export async function defaultUp(
  home: string,
  opts: { readonly run?: Exec; readonly homeDir?: string } = {},
): Promise<{ code: number; detail: string }> {
  const run = opts.run ?? spawnExec;
  const fallback = opts.homeDir ?? homedir();
  const cli = join(import.meta.dir, "cli.ts");
  const cwd = ensureUpCwd(home);
  let result = await run(process.execPath, [cli, "up", "--cwd", cwd], {});
  if (isOmoConfigRefusal(result.code, result.stderr, result.stdout) && !isSame(cwd, fallback)) {
    result = await run(process.execPath, [cli, "up", "--cwd", fallback], {});
  }
  return { code: result.code, detail: detailOf(result) };
}
