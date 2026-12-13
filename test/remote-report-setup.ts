// A fake `hc` machine for the remote-report tests: its home, its report file, and the duty loop's view of the lane.

import { createHash } from "node:crypto";
import { startLane } from "../src/lanes.ts";
import { clearRemoteFileCache } from "../src/remote-fs.ts";
import { setup } from "./harness-setup.ts";

const MACHINE = "macbox";
export const HOME = "/Users/lane";
export const REMOTE_ID = `${MACHINE}/t1`;
export const ANSWER = "The answer.\nr1 served\nr2 unmet: no key";
export const READY = `status: ready\nevidence: commit abc123\nevidence: docs/x.md\n\n${ANSWER}`;

/** What `hc exec --on macbox` prints: the home probe, the report file, and nothing for the checkout stamp. */
export function reader(file: string | undefined) {
  return (args: readonly string[]): string | undefined => {
    const joined = args.join(" ");
    if (joined.includes('printf %s "$HOME"')) return HOME;
    if (joined.includes("sha256sum")) return "REMOVED";
    if (joined.includes("rm -f")) return "GONE";
    if (joined.includes(`${HOME}/dori-reports/`))
      return file === undefined ? undefined : Buffer.from(file).toString("base64");
    return "";
  };
}

/** A machine whose report file is only removed while its sha256 still names the version the hub read. */
export function remoteFile(initial?: string) {
  const state: { file: string | undefined } = { file: initial };
  const exec = (args: readonly string[]): string | undefined => {
    const joined = args.join(" ");
    if (joined.includes('printf %s "$HOME"')) return HOME;
    if (joined.includes("sha256sum")) {
      if (state.file === undefined) return "GONE";
      const digest = args.at(-1) ?? "";
      if (!createHash("sha256").update(state.file).digest("hex").startsWith(digest)) return "DIFFER";
      state.file = undefined;
      return "REMOVED";
    }
    if (joined.includes("rm -f")) {
      state.file = undefined;
      return "GONE";
    }
    if (joined.includes(`${HOME}/dori-reports/`))
      return state.file === undefined ? undefined : Buffer.from(state.file).toString("base64");
    return "";
  };
  return { state, exec };
}

export async function remoteLane(key = "remote-lane") {
  const s = setup();
  const lane = await startLane(s.d, key, s.brief, { cwd: `${HOME}/work`, machine: MACHINE });
  const terminal = s.w.hc.terminals.get(REMOTE_ID)!;
  terminal.status = { state: "working", app: "omo" };
  terminal.screen = "## Progress\n reading the fixture";
  clearRemoteFileCache();
  return { ...s, lane };
}
