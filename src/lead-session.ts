import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { newestSession, projectDirName, sessionCandidates, sessionHeaderCwd } from "./lead-swap-target.ts";
import { refFromText, refText } from "./refs.ts";
import type { SessionRef } from "./runtime/types.ts";

export type LeadSessionPointer = { readonly ref: string; readonly session: string; readonly at: number };

const pointerPath = (home: string): string => join(home, "state", "lead-session.json");

export function leadSessionPointerPath(home: string): string {
  return pointerPath(home);
}

export function readLeadSession(home: string): LeadSessionPointer | undefined {
  try {
    const raw = JSON.parse(readFileSync(pointerPath(home), "utf8")) as Record<string, unknown>;
    const ref = raw["ref"];
    const session = raw["session"];
    const at = raw["at"];
    if (typeof ref !== "string" || ref === "" || typeof session !== "string" || session === "") return undefined;
    return { ref, session, at: typeof at === "number" && Number.isFinite(at) ? at : 0 };
  } catch {
    return undefined;
  }
}

export function writeLeadSession(home: string, ref: SessionRef, session: string, at: number = Date.now()): void {
  const path = pointerPath(home);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ref: refText(ref), session, at })}\n`);
    renameSync(tmp, path);
  } catch {}
}

export function clearLeadSession(home: string): void {
  try {
    rmSync(pointerPath(home), { force: true });
  } catch {}
}

/** `DORI_OMO_SESSIONS` lets a test (or a temporary home) point at its own transcript root. */
export const leadSessionsRoot = (): string =>
  process.env["DORI_OMO_SESSIONS"] ?? join(homedir(), ".omo", "agent", "sessions");

export type ResolveLeadSessionOptions = { readonly sessionsRoot?: string; readonly now?: number };

export function resolveLeadSession(
  home: string,
  ref: SessionRef,
  cwd: string,
  opts: ResolveLeadSessionOptions = {},
): string | undefined {
  const pointer = readLeadSession(home);
  if (pointer !== undefined) {
    if (pointer.ref !== refText(ref)) return undefined;
    if (existsSync(pointer.session)) return pointer.session;
  }
  return newestSession(opts.sessionsRoot ?? leadSessionsRoot(), cwd, opts.now ?? Date.now());
}

/** The transcript pointer for this exact lead, only when its file still exists. */
export function pointerSessionFor(home: string, ref: SessionRef): string | undefined {
  const pointer = readLeadSession(home);
  return pointer !== undefined && pointer.ref === refText(ref) && existsSync(pointer.session)
    ? pointer.session
    : undefined;
}

/** The session a new lead pane should resume: the registered lead's own pointer first, then the newest in this cwd. */
export function resolveResumeSession(
  home: string,
  ref: SessionRef | undefined,
  cwd: string,
  opts: ResolveLeadSessionOptions = {},
): string | undefined {
  if (ref !== undefined) return resolveLeadSession(home, ref, cwd, opts);
  const pointer = readLeadSession(home);
  if (pointer !== undefined && existsSync(pointer.session)) return pointer.session;
  return newestSession(opts.sessionsRoot ?? leadSessionsRoot(), cwd, opts.now ?? Date.now());
}

export type RecordLeadSessionOptions = ResolveLeadSessionOptions & {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly attempts?: number;
  /** Transcripts that must never become this lead's pointer (the previous lead's file and pointer path). */
  readonly exclude?: readonly string[];
};

const mtimeOf = (path: string): number | undefined => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
};

const registeredLeadRef = (home: string): string | undefined => {
  try {
    const raw = JSON.parse(readFileSync(join(home, "roles.json"), "utf8")) as Record<string, unknown>;
    const lead = raw["lead"];
    return typeof lead === "string" && lead !== "" ? refText(refFromText(lead)) : undefined;
  } catch {
    return undefined;
  }
};

/** The recorded lead session's cwd from its transcript header; only when its ref matches the registered lead. */
export function leadPointerCwd(home: string): string | undefined {
  const pointer = readLeadSession(home);
  if (pointer === undefined || !existsSync(pointer.session)) return undefined;
  const lead = registeredLeadRef(home);
  if (lead === undefined || pointer.ref !== lead) return undefined;
  const cwd = sessionHeaderCwd(pointer.session);
  return cwd !== undefined && cwd !== "" ? cwd : undefined;
}

/** The cwd an ensure-up recovery passes to `dori up`: the override env, else the recorded lead cwd, else home. */
export function ensureUpCwd(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env["DORI_UP_CWD"]?.trim();
  if (override !== undefined && override !== "") return override;
  const recorded = leadPointerCwd(home);
  if (recorded !== undefined) {
    let isDirectory = false;
    try {
      isDirectory = statSync(recorded, { throwIfNoEntry: false })?.isDirectory() === true;
    } catch {
      isDirectory = false;
    }
    if (isDirectory) return recorded;
  }
  return homedir();
}

/**
 * Best effort after a lead pane opens with no known session: poll the cwd's transcript directory for a file written
 * since the pane opened, and record it. An older file never becomes the pointer, so a stale transcript cannot freeze
 * the lead. Returns the path it recorded, or undefined when nothing new appeared in the window.
 */
export async function recordOpenedLeadSession(
  home: string,
  ref: SessionRef,
  cwd: string,
  since: number,
  opts: RecordLeadSessionOptions = {},
): Promise<string | undefined> {
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const attempts = opts.attempts ?? 4;
  const root = opts.sessionsRoot ?? leadSessionsRoot();
  const excluded = new Set(opts.exclude ?? []);
  const dir = join(root, projectDirName(cwd));
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (existsSync(dir)) {
      for (const session of sessionCandidates(root, cwd, opts.now ?? Date.now())) {
        const mtime = mtimeOf(session);
        if (!excluded.has(session) && mtime !== undefined && mtime >= since) {
          writeLeadSession(home, ref, session, opts.now ?? Date.now());
          return session;
        }
      }
    }
    if (attempt + 1 < attempts) await sleep(250);
  }
  return undefined;
}
