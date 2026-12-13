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

/** What `hc exec --on macbox` prints: the home probe, the report file, and a successful removal of a matching copy. */
export function reader(file: string | undefined) {
  return (args: readonly string[]): string | undefined => {
    const joined = args.join(" ");
    if (joined.includes('printf %s "$HOME"')) return HOME;
    if (joined.includes("sha256sum")) return "DELETED";
    if (joined.includes("rm -f")) return "GONE";
    if (joined.includes("base64 <")) return file === undefined ? undefined : Buffer.from(file).toString("base64");
    return "";
  };
}

export type RemoteReportState = { file: string | undefined; consumed: string | undefined; deletes: number };

type RemoteReportHooks = {
  noHash?: boolean;
  rewriteBeforeRename?: (state: RemoteReportState) => void;
  rewriteAfterRename?: (state: RemoteReportState) => void;
  rewriteDuringHash?: (state: RemoteReportState) => void;
};

/**
 * A machine that models the report protocol: read restores a leftover `.consumed`, rename protocol moves the report aside,
 * hashes the consumed file and deletes only on a match. The single-file shape an older binary sends is modelled too.
 * Hooks rewrite the file at the race windows a test needs.
 */
export function remoteFile(initial?: string, hooks: RemoteReportHooks = {}) {
  const state: RemoteReportState = { file: initial, consumed: undefined, deletes: 0 };
  const restore = () => {
    if (state.file === undefined && state.consumed !== undefined) {
      state.file = state.consumed;
      state.consumed = undefined;
    }
  };
  const exec = (args: readonly string[]): string | undefined => {
    const joined = args.join(" ");
    if (joined.includes('printf %s "$HOME"')) return HOME;
    if (joined.includes("sha256sum")) {
      const digest = args.at(-1) ?? "";
      if (!joined.includes("mv -f")) {
        if (state.file === undefined) return "NOHASH";
        if (!createHash("sha256").update(state.file).digest("hex").startsWith(digest)) return "DIFFER";
        hooks.rewriteDuringHash?.(state);
        state.file = undefined;
        state.deletes += 1;
        return "REMOVED";
      }
      hooks.rewriteBeforeRename?.(state);
      restore();
      if (state.file === undefined) return "ABSENT";
      state.consumed = state.file;
      state.file = undefined;
      hooks.rewriteAfterRename?.(state);
      if (hooks.noHash === true) {
        restore();
        return "NOHASH";
      }
      if (!createHash("sha256").update(state.consumed!).digest("hex").startsWith(digest)) {
        const fresh = state.file !== undefined;
        restore();
        return fresh ? "STRANDED" : "RESTORED";
      }
      state.consumed = undefined;
      state.deletes += 1;
      return "DELETED";
    }
    if (joined.includes("rm -f")) {
      state.file = undefined;
      state.consumed = undefined;
      return "GONE";
    }
    if (joined.includes("base64 <")) {
      if (joined.includes("mv -f")) restore();
      return state.file === undefined ? undefined : Buffer.from(state.file).toString("base64");
    }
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
