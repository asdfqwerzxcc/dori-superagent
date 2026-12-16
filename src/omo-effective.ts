import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { envHome, isSame, protectedRoot } from "./omo-guards.ts";
import {
  activeProfile,
  documentFormatOnMutation,
  formatOnMutationOff,
  mergeFormatOnMutation,
} from "./omo-config-layers.ts";
import { parseJsonc } from "./omo-jsonc.ts";
import { Refusal } from "./refusal.ts";

/** Project config directories omo deep-merges for `sessionCwd`: outermost ancestor first, cwd last, home excluded. */
export const omoProjectConfigDirs = (sessionCwd: string): readonly string[] => {
  const home = envHome();
  const dirs: string[] = [];
  let dir = resolve(sessionCwd);
  for (let i = 0; i < 256; i++) {
    if (isSame(dir, home)) break;
    dirs.push(dir);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return dirs.reverse();
};

/** Ancestor directories above `sessionCwd` up to omo's home/root boundary, skipping protected roots. */
export const omoAncestorDirs = (sessionCwd: string): readonly string[] => {
  const home = envHome();
  const dirs: string[] = [];
  let dir = dirname(resolve(sessionCwd));
  for (let i = 0; i < 256; i++) {
    if (isSame(dir, home) || protectedRoot(dir)) break;
    dirs.push(dir);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return dirs;
};

const userConfigPath = (): string | undefined => {
  const dir = join(envHome(), ".omo");
  for (const name of ["omo.jsonc", "omo.json"]) {
    const path = join(dir, name);
    if (existsSync(path)) return path;
  }
  return undefined;
};

/** Fails closed when the effective merged omo config for `sessionCwd` does not positively disable formatOnMutation. */
export function assertEffectiveFormattingOff(
  sessionCwd: string,
  existingConfig: (dir: string) => string | undefined,
): void {
  const sources: string[] = [];
  const user = userConfigPath();
  if (user !== undefined) sources.push(user);
  for (const dir of omoProjectConfigDirs(sessionCwd)) {
    if (protectedRoot(dir)) continue;
    const path = existingConfig(dir);
    if (path !== undefined) sources.push(path);
  }
  const profile = activeProfile();
  let merged: unknown;
  const enabledPaths: string[] = [];
  for (const path of sources) {
    let doc: Record<string, unknown>;
    try {
      doc = parseJsonc(readFileSync(path, "utf8"));
    } catch (e) {
      throw new Refusal(
        `cannot read omo config ${path}: ${e instanceof Error ? e.message : String(e)}; ` +
          `fix or remove the file before starting dori sessions`,
      );
    }
    const layer = documentFormatOnMutation(doc, profile);
    if (layer === undefined) continue;
    merged = mergeFormatOnMutation(merged, layer);
    if (!formatOnMutationOff(layer)) enabledPaths.push(path);
  }
  if (formatOnMutationOff(merged)) return;
  const detail = enabledPaths.length > 0 ? ` (enabled by ${enabledPaths.join(", ")})` : "";
  throw new Refusal(
    `omo-senpi formatOnMutation would stay enabled for session cwd ${sessionCwd}${detail}; ` +
      `make .omo/ gitignored so dori can write a mode-off config there, or set formatOnMutation.mode to "off" in the existing config`,
  );
}
