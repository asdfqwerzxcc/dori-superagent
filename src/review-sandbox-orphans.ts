import { openSync, readFileSync, readdirSync, closeSync, writeSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ReviewSandboxCleanupOptions } from "./review-sandbox.ts";

export type OrphanSandbox = {
  readonly id?: string;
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
    const record = value as Partial<OrphanSandbox> & { consumed?: unknown };
    return typeof record.path === "string" &&
      typeof record.job === "string" &&
      typeof record.at === "number" &&
      typeof record.error === "string" &&
      (record.id === undefined || typeof record.id === "string")
      ? {
          ...(record.id === undefined ? {} : { id: record.id }),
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

export const readOrphans = (root: string): OrphanSandbox[] => {
  const records = [ORPHAN_FILE(root), ...fallbackFiles(root)].flatMap(readOrphanFile);
  const consumed = new Set<string>();
  const active = new Map<string, OrphanSandbox>();
  const legacy: OrphanSandbox[] = [];
  for (const record of records) {
    if ("consumed" in record) {
      if (record.id !== undefined) {
        consumed.add(record.id);
        active.delete(record.id);
      }
    } else if (record.id === undefined) legacy.push(record);
    else if (!consumed.has(record.id) && !active.has(record.id)) active.set(record.id, record);
  }
  return [...active.values(), ...legacy];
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
  const journalRecord = { ...record, id: record.id ?? randomUUID() };
  try {
    mkdirSync(join(root, "state", "reviews"), { recursive: true });
    appendRecord(ORPHAN_FILE(root), journalRecord);
    return undefined;
  } catch (primaryError) {
    try {
      mkdirSync(ORPHAN_DIR(root), { recursive: true });
      appendRecord(join(ORPHAN_DIR(root), `orphan-${process.pid}.jsonl`), journalRecord);
      return `; orphan record saved to fallback: ${primaryError instanceof Error ? primaryError.message : String(primaryError)}`;
    } catch (fallbackError) {
      return `; could not record orphan: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`;
    }
  }
}

export function recordConsumed(root: string, record: OrphanSandbox): void {
  if (record.id === undefined) return;
  const consumed: ConsumedOrphan = { ...record, id: record.id, consumed: true };
  mkdirSync(join(root, "state", "reviews"), { recursive: true });
  try {
    appendRecord(ORPHAN_FILE(root), consumed);
  } catch {
    mkdirSync(ORPHAN_DIR(root), { recursive: true });
    appendRecord(join(ORPHAN_DIR(root), `orphan-${process.pid}.jsonl`), consumed);
  }
}
