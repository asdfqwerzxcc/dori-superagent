import { existsSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

const packageName = (dir: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const name = parsed !== null && typeof parsed === "object" ? (parsed as { name?: unknown }).name : undefined;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
};

export function linkNodeModules(checkout: string, projectDir: string | undefined): "linked" | "absent" {
  if (projectDir === undefined) return "absent";
  const source = join(projectDir, "node_modules");
  if (!existsSync(source)) return "absent";
  const ours = packageName(projectDir);
  const theirs = packageName(checkout);
  if (ours !== undefined && theirs !== undefined && ours !== theirs) return "absent";
  try {
    symlinkSync(source, join(checkout, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    return "linked";
  } catch {
    return "absent";
  }
}

export const removeReviewSandbox = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
};
