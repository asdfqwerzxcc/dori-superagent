// Which sandboxes a running review still owns: a foreground `dori review` has no activeJobs record, so without this
// marker a sweep would call its checkout "unrecorded" and delete it under a live reviewer.

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readJson } from "./json-file.ts";
import { HOSTNAME, processStartTime, sameProcess } from "./process-identity.ts";

/** The process a marker names: host and start time make a reused pid no proof that the owner still runs. */
export type LiveSandboxOwner = { readonly pid: number; readonly host: string; readonly startTime: number | null };
type LiveSandbox = LiveSandboxOwner & { readonly path: string; readonly at: number };

const liveDir = (root: string): string => join(root, "state", "reviews", "sandbox-live");
const markerPath = (root: string, dir: string): string => join(liveDir(root), `${basename(dir)}.json`);

const ownOwner = (): LiveSandboxOwner => ({
  pid: process.pid,
  host: HOSTNAME,
  startTime: processStartTime(process.pid),
});

export function registerLiveSandbox(root: string, dir: string, owner: LiveSandboxOwner = ownOwner()): void {
  try {
    mkdirSync(liveDir(root), { recursive: true });
    writeFileSync(markerPath(root, dir), JSON.stringify({ ...owner, path: dir, at: Date.now() }));
  } catch {
    // A missing marker only risks a manual sweep, never the review.
  }
}

export function unregisterLiveSandbox(root: string, dir: string): void {
  try {
    rmSync(markerPath(root, dir), { force: true });
  } catch {
    // The sweep cleans a marker it cannot remove later.
  }
}

const readMarker = (path: string): LiveSandbox | undefined => {
  try {
    const value = readJson<Partial<LiveSandbox>>(path);
    return value !== undefined &&
      typeof value.path === "string" &&
      typeof value.host === "string" &&
      typeof value.pid === "number" &&
      (typeof value.startTime === "number" || value.startTime === null)
      ? (value as LiveSandbox)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Sandbox paths whose owner still runs on this host. A marker whose sandbox is gone, whose host is another machine, or
 * whose pid and start time are not this machine's live process is noise: it is deleted, so a crash or reboot cannot
 * shield a leftover forever. Liveness is the process identity, never a clock, so a foreign host never protects.
 */
export function liveSandboxes(root: string): Set<string> {
  const live = new Set<string>();
  let names: string[];
  try {
    names = readdirSync(liveDir(root)).filter((name) => name.endsWith(".json"));
  } catch {
    return live;
  }
  for (const name of names) {
    const path = join(liveDir(root), name);
    const record = readMarker(path);
    const owned =
      record !== undefined &&
      record.host === HOSTNAME &&
      existsSync(record.path) &&
      sameProcess(record.pid, record.startTime);
    if (owned) live.add(record.path);
    else
      try {
        rmSync(path, { force: true });
      } catch {
        // An undeletable marker is still not evidence of a live sandbox.
      }
  }
  return live;
}
