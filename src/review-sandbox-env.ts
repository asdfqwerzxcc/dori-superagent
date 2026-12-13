import { existsSync, mkdirSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

const gitHubVar = (name: string): boolean => /^gh_|^github|token/i.test(name);
const cleanEntry = (entry: string): string => resolve(entry.trim().replace(/^"|"$/g, ""));

function ghDirs(pathValue: string, exists: (path: string) => boolean): Set<string> {
  const names = process.platform === "win32" ? ["gh.exe", "gh.cmd", "gh.bat", "gh"] : ["gh"];
  const dirs = new Set<string>();
  for (const entry of pathValue.split(delimiter)) {
    if (entry.trim() === "") continue;
    const dir = cleanEntry(entry);
    if (names.some((name) => exists(join(dir, name)))) dirs.add(dir);
  }
  return dirs;
}

export function reviewerEnvironment(dir: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && !gitHubVar(name)) out[name] = value;
  for (const key of Object.keys(out).filter((name) => /^path$/i.test(name))) {
    const blocked = ghDirs(out[key]!, existsSync);
    out[key] = out[key]!.split(delimiter)
      .filter((entry) => entry.trim() !== "" && !blocked.has(cleanEntry(entry)))
      .join(delimiter);
  }
  const config = join(dir, "gh-config");
  mkdirSync(config, { recursive: true });
  out["GH_CONFIG_DIR"] = config;
  out["XDG_CONFIG_HOME"] = config;
  out["GIT_TERMINAL_PROMPT"] = "0";
  out["GIT_SSH_COMMAND"] = "git-ssh-disabled";
  return out;
}
