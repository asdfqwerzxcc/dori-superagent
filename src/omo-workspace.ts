import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { writeJson } from "./json-file.ts";
import { Refusal } from "./refusal.ts";

/** The omo project config dori owns under a workspace root: omo reads `.omo/omo.json(c)` from cwd up to $HOME. */
export const omoProjectConfigPath = (root: string): string => {
  const dir = join(root, ".omo");
  for (const name of ["omo.jsonc", "omo.json"]) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return join(dir, "omo.json");
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Turns omo's mutation-time autoformatter off for every session whose cwd descends from `root`.
 *
 * The omo-senpi LSP extension formats `write`, `edit` and apply_patch results: it first asks its packaged LSP daemon,
 * whose `format` tool sends the language server `insertSpaces: false` (tabs), overriding the repo's biome.jsonc. A
 * save therefore rewrote 2-space files as tabs. `formatOnMutation.mode = "off"` stops the hook; the repo's own
 * `bun run check` / formatter still enforces style explicitly. Other config keys are preserved.
 */
export function ensureNoMutationFormat(root: string): boolean {
  const path = omoProjectConfigPath(root);
  let config: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!isObject(parsed)) throw new Error("expected a JSON object");
      config = parsed;
    } catch (e) {
      throw new Refusal(
        `cannot update ${path}: ${e instanceof Error ? e.message : String(e)}; ` +
          `set formatOnMutation.mode to "off" there or remove the file`,
      );
    }
  }
  const current = config["formatOnMutation"];
  const next = { ...(isObject(current) ? current : {}), mode: "off" };
  if (JSON.stringify(current) === JSON.stringify(next)) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeJson(path, { ...config, formatOnMutation: next });
  return true;
}

const contains = (parent: string, child: string): boolean => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Ensures the harness workspace config disables the mutation formatter for local dori sessions: `doriHome` covers the
 * lead, duty and the default `<doriHome>/worktrees` lane trees; a custom `DORI_WORKTREES_DIR` outside it gets its own.
 */
export function ensureDoriOmoConfig(doriHome: string, worktrees: string): void {
  ensureNoMutationFormat(doriHome);
  // The worktrees root must sit in the cwd ancestor chain of each lane; a root outside doriHome would not see its config.
  if (!contains(doriHome, worktrees)) ensureNoMutationFormat(worktrees);
}
