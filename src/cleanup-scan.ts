import { lstatSync, readdirSync, type Stats } from "node:fs";
import { join } from "node:path";

export type CleanupFailure = { readonly path: string; readonly error: string };

export type CleanupIo = {
  readonly lstat: (path: string) => Stats | undefined;
  readonly readdir: (path: string) => string[];
};

export const defaultIo: CleanupIo = {
  lstat: (path) => lstatSync(path, { throwIfNoEntry: false }),
  readdir: (path) => readdirSync(path),
};

export type FileNode = { readonly path: string; readonly bytes: number; readonly mtimeMs: number };

export type TreeStats = {
  readonly bytes: number;
  readonly mtimeMs: number;
  readonly newestMtimeMs: number;
  readonly overCap?: FileNode[];
};

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const vanished = (e: unknown): boolean => {
  const code = typeof e === "object" && e !== null ? (e as { readonly code?: unknown }).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * Recursive size and timestamps, without following symlinks. Vanished descendants cost only their own bytes; any
 * other scan failure is recorded so the caller keeps the entry and surfaces the error.
 */
export const scanTree = (
  path: string,
  io: CleanupIo,
  failures: CleanupFailure[],
  overBytes: number,
): TreeStats | undefined => {
  let st: Stats | undefined;
  try {
    st = io.lstat(path);
  } catch (e) {
    if (!vanished(e)) failures.push({ path, error: errorText(e) });
    return undefined;
  }
  if (st === undefined) return undefined;
  const mtimeMs = st.mtimeMs;
  if (!st.isDirectory()) {
    if (!st.isFile() || st.size <= overBytes) return { bytes: st.size, mtimeMs, newestMtimeMs: mtimeMs };
    const overCap: FileNode[] = [{ path, bytes: st.size, mtimeMs }];
    return { bytes: st.size, mtimeMs, newestMtimeMs: mtimeMs, overCap };
  }
  let names: string[];
  try {
    names = io.readdir(path);
  } catch (e) {
    if (!vanished(e)) failures.push({ path, error: errorText(e) });
    return { bytes: 0, mtimeMs, newestMtimeMs: mtimeMs };
  }
  let total = 0;
  let newestMtimeMs = mtimeMs;
  let overCap: FileNode[] | undefined;
  for (const name of names) {
    const child = scanTree(join(path, name), io, failures, overBytes);
    if (child === undefined) continue;
    total += child.bytes;
    if (child.newestMtimeMs > newestMtimeMs) newestMtimeMs = child.newestMtimeMs;
    if (child.overCap !== undefined) {
      if (overCap === undefined) overCap = [];
      overCap.push(...child.overCap);
    }
  }
  return overCap === undefined
    ? { bytes: total, mtimeMs, newestMtimeMs }
    : { bytes: total, mtimeMs, newestMtimeMs, overCap };
};

export const children = (root: string, io: CleanupIo, failures: CleanupFailure[]): { name: string; path: string }[] => {
  try {
    return io.readdir(root).map((name) => ({ name, path: join(root, name) }));
  } catch (e) {
    if (!vanished(e)) failures.push({ path: root, error: errorText(e) });
    return [];
  }
};
