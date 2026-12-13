import { openSync, readFileSync, readdirSync, closeSync, writeSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ReviewSandboxCleanupOptions } from "./review-sandbox.ts";

export type OrphanSandbox = {
  readonly path: string;
  readonly job: string;
  readonly at: number;
  readonly error: string;
};
type ConsumedOrphan = OrphanSandbox & { readonly consumed: true };
type JournalRecord = OrphanSandbox | ConsumedOrphan;

export const ORPHAN_FILE = (root: string): string => join(root, "state", "reviews", "orphan-sandboxes.txt");
export const ORPHAN_DIR = (root: string): string => join(root, "state", "reviews", "orphans");

const parse = (line: string): JournalRecord | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    if (value === null || typeof value !== "object") return undefined;
    const record = value as Partial<OrphanSandbox>;
    return typeof record.path === "string" &&
      typeof record.job === "string" &&
      typeof record.at === "number" &&
      typeof record.error === "string"
      ? {
          path: record.path,
          job: record.job,
          at: record.at,
          error: record.error,
          ...("consumed" in value && value.consumed === true ? { consumed: true as const } : {}),
        }
      : undefined;
  } catch {
    return undefined;
  }
};

export const readOrphanFile = (path: string): JournalRecord[] => {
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
  const consumed = new Set<string>();
  const active = new Map<string, OrphanSandbox>();
  for (const record of records) {
    const id = key(record);
    if ("consumed" in record) {
      consumed.add(id);
      active.delete(id);
    } else if (!consumed.has(id) && !active.has(id)) active.set(id, record);
  }
  return [...active.values()];
};

const appendRecord = (path: string, record: JournalRecord): void => {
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

export function recordConsumed(root: string, record: OrphanSandbox): void {
  const consumed: ConsumedOrphan = { ...record, consumed: true };
  mkdirSync(join(root, "state", "reviews"), { recursive: true });
  try {
    appendRecord(ORPHAN_FILE(root), consumed);
  } catch {
    mkdirSync(ORPHAN_DIR(root), { recursive: true });
    appendRecord(join(ORPHAN_DIR(root), `orphan-${process.pid}.jsonl`), consumed);
  }
}
