import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Deps } from "./harness.ts";
import { processStartTime, sameProcess } from "./process-identity.ts";

type LockBody = { pid: number; at: number; nonce: string; startedAt?: number };

/** A lock's recorded owner, without judging it: what `dori duty status` and the supervisor report. */
export type LockHolder = {
  readonly pid: number;
  readonly startedAt?: number;
  readonly at: number;
  readonly alive: boolean;
};

function readLock(path: string): LockBody | "missing" | "corrupt" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw e;
  }
  try {
    const v = JSON.parse(text) as Partial<LockBody>;
    if (typeof v.pid !== "number" || typeof v.nonce !== "string") return "corrupt";
    return {
      pid: v.pid,
      at: typeof v.at === "number" ? v.at : 0,
      nonce: v.nonce,
      ...(typeof v.startedAt === "number" ? { startedAt: v.startedAt } : {}),
    };
  } catch {
    return "corrupt";
  }
}

const sameLock = (a: LockBody | "missing" | "corrupt", b: LockBody | "missing" | "corrupt"): boolean =>
  typeof a === "string" || typeof b === "string" ? a === b : a.nonce === b.nonce;

/**
 * The lock's body and whether its owner is still the process it named. A pid alone is reused by the OS, so the holder's
 * OS start time is part of the identity; a lock from before start times recorded only a pid, and that pid is evidence.
 */
export function lockHolder(path: string): LockHolder | "missing" | "corrupt" {
  const seen = readLock(path);
  if (typeof seen === "string") return seen;
  return {
    pid: seen.pid,
    ...(seen.startedAt === undefined ? {} : { startedAt: seen.startedAt }),
    at: seen.at,
    alive: sameProcess(seen.pid, seen.startedAt ?? null),
  };
}

/**
 * The lock is created whole with link(2), so it never exists half-written. A dead holder's (or corrupt) lock is
 * moved aside with rename(2), which only one process can win; if what was moved is not the lock judged stale, it
 * is linked back and this process backs off.
 */
export function acquire(d: Deps, path: string = d.store.lockPath("loop")): { nonce: string } | { holder: string } {
  const nonce = randomUUID();
  const tmp = `${path}.${nonce}`;
  const startedAt = processStartTime(process.pid) ?? undefined;
  writeFileSync(
    tmp,
    JSON.stringify({ pid: process.pid, at: d.now(), nonce, ...(startedAt === undefined ? {} : { startedAt }) }),
  );
  try {
    for (let i = 0; i < 3; i++) {
      try {
        linkSync(tmp, path);
        return { nonce };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const seen = readLock(path);
      if (seen === "missing") continue;
      if (seen !== "corrupt" && sameProcess(seen.pid, seen.startedAt ?? null))
        return {
          holder: `locked by pid ${seen.pid}${seen.startedAt === undefined ? "" : ` started ${new Date(seen.startedAt).toISOString()}`}`,
        };
      const aside = `${path}.stale.${nonce}`;
      try {
        renameSync(path, aside);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      if (!sameLock(readLock(aside), seen)) {
        restore(aside, path);
        return { holder: "lock changed hands during takeover" };
      }
      rmSync(aside, { force: true });
    }
    return { holder: "lock contended" };
  } finally {
    rmSync(tmp, { force: true });
  }
}

export const holds = (d: Deps, nonce: string): boolean => {
  const l = readLock(d.store.lockPath("loop"));
  return typeof l !== "string" && l.nonce === nonce;
};

export function release(d: Deps, nonce: string, path: string = d.store.lockPath("loop")): void {
  const aside = `${path}.release.${nonce}`;
  try {
    renameSync(path, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  const moved = readLock(aside);
  if (typeof moved === "string" || moved.nonce !== nonce) restore(aside, path);
  else rmSync(aside, { force: true });
}

/** Puts a lock that was moved by mistake back. If a newer lock took its place, the moved one is left aside, never deleted. */
export function restore(aside: string, path: string): void {
  try {
    linkSync(aside, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
    throw e;
  }
  rmSync(aside, { force: true });
}
