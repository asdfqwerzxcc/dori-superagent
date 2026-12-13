import { openSync, readFileSync, readdirSync, closeSync, unlinkSync, writeSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ReviewSandboxCleanupOptions } from "./review-sandbox.ts";

export type OrphanSandbox = {
  readonly path: string;
  readonly job: string;
  readonly at: number;
  readonly error: string;
};

export const ORPHAN_FILE = (root: string): string => join(root, "state", "reviews", "orphan-sandboxes.txt");
export const ORPHAN_DIR = (root: string): string => join(root, "state", "reviews", "orphans");

const parse = (line: string): OrphanSandbox | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    if (value === null || typeof value !== "object") return undefined;
    const record = value as Partial<OrphanSandbox>;
    return typeof record.path === "string" &&
      typeof record.job === "string" &&
      typeof record.at === "number" &&
      typeof record.error === "string"
      ? { path: record.path, job: record.job, at: record.at, error: record.error }
      : undefined;
  } catch {
    return undefined;
  }
};

export const readOrphanFile = (path: string): OrphanSandbox[] => {
  try {
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .flatMap((line) => {
        const record = parse(line);
        return record === undefined ? [] : [record];
      });
  } catch {
    return [];
  }
};

export const fallbackFiles = (root: string): string[] => {
  try {
    return readdirSync(ORPHAN_DIR(root))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(ORPHAN_DIR(root), name));
  } catch {
    return [];
  }
};

const key = (record: OrphanSandbox): string => `${record.path}\0${record.job}\0${record.at}\0${record.error}`;

export const readOrphans = (root: string): OrphanSandbox[] => {
  const records = [ORPHAN_FILE(root), ...fallbackFiles(root)].flatMap(readOrphanFile);
  const seen = new Set<string>();
  return records.filter((record) => {
    const id = key(record);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};

const appendRecord = (path: string, record: OrphanSandbox): void => {
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`);
  } finally {
    closeSync(fd);
  }
};

export function recordOrphan(
  root: string,
  record: OrphanSandbox,
  _opts: ReviewSandboxCleanupOptions = {},
): string | undefined {
  try {
    mkdirSync(join(root, "state", "reviews"), { recursive: true });
    appendRecord(ORPHAN_FILE(root), record);
    return undefined;
  } catch (primaryError) {
    try {
      mkdirSync(ORPHAN_DIR(root), { recursive: true });
      appendRecord(join(ORPHAN_DIR(root), `orphan-${process.pid}.jsonl`), record);
      return `; orphan record saved to fallback: ${primaryError instanceof Error ? primaryError.message : String(primaryError)}`;
    } catch (fallbackError) {
      return `; could not record orphan: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`;
    }
  }
}

export const removeJournalFiles = (root: string): void => {
  for (const path of [ORPHAN_FILE(root), ...fallbackFiles(root)]) {
    try {
      unlinkSync(path);
    } catch {
      // A concurrent append remains readable on the next sweep.
    }
  }
};
