import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  activeProfile,
  documentFormatLayers,
  formatOnMutationOff,
  mergeFormatLayers,
  type FormatOnMutationLayers,
} from "./omo-config-layers.ts";
import { canonicalPath, envHome, homeBoundaries, isSame, protectedRoot } from "./omo-guards.ts";
import { parseJsonc } from "./omo-jsonc.ts";
import { Refusal } from "./refusal.ts";

const atBoundary = (dir: string, boundaries: readonly string[]): boolean => {
  const real = canonicalPath(dir);
  return boundaries.some((boundary) => isSame(dir, boundary) || isSame(real, boundary));
};

/** Project config directories omo deep-merges for `sessionCwd`: outermost ancestor first, cwd last, both homes excluded. */
export const omoProjectConfigDirs = (
  sessionCwd: string,
  boundaries: readonly string[] = homeBoundaries(),
): readonly string[] => {
  const edges = boundaries.map(canonicalPath);
  const dirs: string[] = [];
  let dir = resolve(sessionCwd);
  for (let i = 0; i < 256; i++) {
    if (atBoundary(dir, edges)) break;
    dirs.push(dir);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return dirs.reverse();
};

/** Ancestor directories above `sessionCwd` up to omo's home/root boundary, skipping protected roots. */
export const omoAncestorDirs = (sessionCwd: string): readonly string[] => {
  const boundaries = homeBoundaries();
  const dirs: string[] = [];
  let dir = dirname(resolve(sessionCwd));
  for (let i = 0; i < 256; i++) {
    if (boundaries.some((home) => isSame(dir, home)) || protectedRoot(dir)) break;
    dirs.push(dir);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return dirs;
};

const AGENT_DIR_ENV = ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"] as const;
const AGENT_DIR_ONLY_ENV = [
  "OMO_CONTEXT_FILES_AGENT_DIR_ONLY",
  "SENPI_CONTEXT_FILES_AGENT_DIR_ONLY",
  "PI_CONTEXT_FILES_AGENT_DIR_ONLY",
] as const;

const flag = (value: string | undefined): boolean | undefined => {
  switch (value?.trim().toLowerCase()) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    case "0":
    case "false":
    case "no":
    case "off":
      return false;
    default:
      return undefined;
  }
};

const agentDirOnly = (agentDir: string): boolean => {
  for (const key of AGENT_DIR_ONLY_ENV) {
    const value = flag(process.env[key]);
    if (value !== undefined) return value;
  }
  for (const name of ["settings.jsonc", "settings.json"]) {
    const path = join(agentDir, name);
    if (!existsSync(path)) continue;
    try {
      const settings = parseJsonc(readFileSync(path, "utf8"));
      const context = settings["contextFiles"];
      return typeof context === "object" && context !== null && Reflect.get(context, "agentDirOnly") === true;
    } catch {
      return false;
    }
  }
  return false;
};

/** The user-level omo config file omo resolves through OMO/SENPI/PI agent-dir settings or $HOME/.omo. */
export const omoUserConfigPath = (): string | undefined => {
  let root = join(envHome(), ".omo");
  for (const key of AGENT_DIR_ENV) {
    const agentDir = process.env[key]?.trim();
    if (agentDir === undefined || agentDir === "") continue;
    if (agentDirOnly(agentDir)) root = agentDir;
    break;
  }
  for (const name of ["omo.jsonc", "omo.json"]) {
    const path = join(root, name);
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
  const user = omoUserConfigPath();
  if (user !== undefined) sources.push(user);
  for (const dir of omoProjectConfigDirs(sessionCwd)) {
    const path = existingConfig(dir);
    if (path !== undefined) sources.push(path);
  }
  const profile = activeProfile();
  const layers: FormatOnMutationLayers[] = [];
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
    const layer = documentFormatLayers(doc, profile);
    layers.push(layer);
    if (Object.values(layer).some((value) => value !== undefined && !formatOnMutationOff(value)))
      enabledPaths.push(path);
  }
  if (formatOnMutationOff(mergeFormatLayers(layers))) return;
  const detail = enabledPaths.length > 0 ? ` (enabled by ${enabledPaths.join(", ")})` : "";
  throw new Refusal(
    `omo-senpi formatOnMutation would stay enabled for session cwd ${sessionCwd}${detail}; ` +
      `make .omo/ gitignored so dori can write a mode-off config there, or set formatOnMutation.mode to "off" in the existing config`,
  );
}

export const isOmoConfigRefusal = (code: number, stderr: string, stdout = ""): boolean =>
  code === 2 &&
  /omo-senpi formatOnMutation|omo config|formatOnMutation\.mode|cannot (?:read|write|update|create) .*?\.omo/i.test(
    `${stderr}\n${stdout}`,
  );
