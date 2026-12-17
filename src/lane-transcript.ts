// Fills a lane record with the last write time of its own omo transcript, matched by checkout cwd and kickoff lane key.

import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { projectDirName } from "./lead-swap-target.ts";
import type { Lane } from "./store-types.ts";

const HEADER_BYTES = 65_536;
export type TranscriptStamp = { readonly path: string; readonly mtimeMs: number };

const normPath = (path: string): string => path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
const matches = new Map<string, boolean>();

function ownTranscript(path: string, cwd: string, key: string): boolean {
  const cacheKey = `${path}|${key}`;
  const cached = matches.get(cacheKey);
  if (cached !== undefined) return cached;
  let match = false;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(HEADER_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, read).toString("utf8");
    const header = JSON.parse(text.split("\n", 1)[0] ?? "") as { cwd?: unknown };
    const kickoff = `Your lane key is ${key}`;
    const at = text.indexOf(kickoff);
    const after = at < 0 ? "" : (text[at + kickoff.length] ?? "");
    match =
      typeof header.cwd === "string" &&
      normPath(header.cwd) === normPath(cwd) &&
      at >= 0 &&
      (after === "" || !/[A-Za-z0-9_-]/.test(after));
  } catch {
    match = false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (match) matches.set(cacheKey, true);
  return match;
}

export function laneTranscript(sessionsRoot: string, lane: Lane): TranscriptStamp | undefined {
  if (lane.machine !== undefined || lane.sessionRef.runtime === "omo-host") return undefined;
  const cwd = lane.worktree ?? lane.cwd;
  if (cwd === "") return undefined;
  const dir = join(sessionsRoot, projectDirName(cwd));
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return undefined;
  }
  const files = names.flatMap((name) => {
    const path = join(dir, name);
    try {
      return [{ path, mtimeMs: statSync(path).mtimeMs }];
    } catch {
      return [];
    }
  });
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.find((file) => ownTranscript(file.path, cwd, lane.key));
}

export const defaultOmoSessions = (): string =>
  process.env["DORI_OMO_SESSIONS"] || join(homedir(), ".omo", "agent", "sessions");

export function rememberTranscript(sessionsRoot: string, lane: Lane): boolean {
  const stamp = laneTranscript(sessionsRoot, lane);
  if (stamp === undefined) {
    if (lane.transcriptPath === undefined && lane.lastTranscriptAt === undefined) return false;
    delete lane.transcriptPath;
    delete lane.lastTranscriptAt;
    return true;
  }
  if (lane.transcriptPath === stamp.path && lane.lastTranscriptAt === stamp.mtimeMs) return false;
  lane.transcriptPath = stamp.path;
  lane.lastTranscriptAt = stamp.mtimeMs;
  return true;
}

export function recordTranscript(d: Deps, lane: Lane): boolean {
  const changed = rememberTranscript(d.omoSessions ?? defaultOmoSessions(), lane);
  if (changed && lane.lastTranscriptAt !== undefined && lane.lastTranscriptAt > lane.lastActivityAt)
    lane.lastActivityAt = lane.lastTranscriptAt;
  return changed;
}
