import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { writeJson } from "./json-file.ts";
import { Refusal } from "./refusal.ts";

const CONFIG_NAMES = ["omo.jsonc", "omo.json"] as const;

type Token = { readonly text: string; readonly start: number; readonly end: number };

const lstatOf = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

const isRegularFile = (path: string): boolean => {
  const st = lstatOf(path);
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
};

/**
 * The project omo config under `root`, matching omo's resolver: a symlinked `.omo` dir or config file is ignored, never
 * followed or replaced. Returns the file omo reads (existing regular jsonc/json) or the missing file to create.
 */
export const omoProjectConfigPath = (root: string): string | undefined => {
  if (!existsSync(root) || !statSync(root).isDirectory()) return undefined;
  const dir = join(root, ".omo");
  const dirStat = lstatOf(dir);
  if (dirStat !== undefined && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) return undefined;
  for (const name of CONFIG_NAMES) {
    const path = join(dir, name);
    if (isRegularFile(path)) return path;
  }
  for (const name of ["omo.json", "omo.jsonc"] as const) {
    if (lstatOf(join(dir, name)) === undefined) return join(dir, name);
  }
  return undefined;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Tokenizes JSONC: BOM, whitespace and `//`/`/* *\/` comments are skipped; strings stay whole. */
function tokenizeJsonc(source: string): Token[] {
  const tokens: Token[] = [];
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated comment");
      i = end + 2;
      continue;
    }
    if (ch === '"') {
      const start = i++;
      let closed = false;
      while (i < source.length) {
        const c = source[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        if (c === "\n" || c === "\r") break;
        i++;
      }
      if (!closed) throw new Error("unterminated string");
      tokens.push({ text: source.slice(start, i), start, end: i });
      continue;
    }
    if ("{}[]:,".includes(ch)) {
      tokens.push({ text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    const start = i;
    while (i < source.length) {
      const c = source[i]!;
      if (/\s/.test(c) || '{}[]:,"'.includes(c) || (c === "/" && (source[i + 1] === "/" || source[i + 1] === "*")))
        break;
      i++;
    }
    if (i === start) throw new Error(`unexpected character ${ch}`);
    tokens.push({ text: source.slice(start, i), start, end: i });
  }
  return tokens;
}

function validateJsonc(tokens: readonly Token[]): void {
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const next = tokens[i + 1]?.text;
    if (token.text === "," && (next === "}" || next === "]")) continue;
    parts.push(token.text);
  }
  const value: unknown = JSON.parse(parts.join(" "));
  if (!isObject(value)) throw new Error("expected a JSON object");
}

function containerEnd(tokens: readonly Token[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    const text = tokens[i]!.text;
    if (text === "{" || text === "[") depth++;
    else if (text === "}" || text === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error("unbalanced brackets");
}

function skipValue(tokens: readonly Token[], index: number): number {
  const text = tokens[index]?.text;
  if (text === undefined) throw new Error("unexpected end of input");
  return text === "{" || text === "[" ? containerEnd(tokens, index) : index;
}

type Property = {
  readonly key: string;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly comma: number | undefined;
};

function propertiesOf(tokens: readonly Token[], openIndex: number): Property[] {
  const close = containerEnd(tokens, openIndex);
  const properties: Property[] = [];
  let i = openIndex + 1;
  while (i < close) {
    const keyToken = tokens[i];
    const key: unknown = keyToken?.text.startsWith('"') === true ? JSON.parse(keyToken.text) : undefined;
    if (typeof key !== "string") throw new Error("expected property name");
    if (tokens[i + 1]?.text !== ":") throw new Error("expected colon");
    const valueStart = i + 2;
    const valueEnd = skipValue(tokens, valueStart);
    const comma = valueEnd + 1 < close && tokens[valueEnd + 1]?.text === "," ? valueEnd + 1 : undefined;
    properties.push({ key, valueStart, valueEnd, comma });
    i = (comma ?? valueEnd) + 1;
  }
  return properties;
}

function insertProperty(
  tokens: readonly Token[],
  openIndex: number,
  properties: readonly Property[],
  text: string,
): { readonly pos: number; readonly insert: string } {
  const last = properties.at(-1);
  if (last === undefined) return { pos: tokens[openIndex]!.end, insert: ` ${text} ` };
  if (last.comma !== undefined) return { pos: tokens[last.comma]!.end, insert: ` ${text}` };
  return { pos: tokens[last.valueEnd]!.end, insert: `, ${text}` };
}

function setModeOff(source: string): string | undefined {
  const tokens = tokenizeJsonc(source);
  validateJsonc(tokens);
  if (tokens[0]?.text !== "{") throw new Error("expected a JSON object");
  const rootProps = propertiesOf(tokens, 0);
  const formatProp = [...rootProps].reverse().find((property) => property.key === "formatOnMutation");
  if (formatProp === undefined) {
    const edit = insertProperty(tokens, 0, rootProps, `"formatOnMutation": { "mode": "off" }`);
    return source.slice(0, edit.pos) + edit.insert + source.slice(edit.pos);
  }
  const valueToken = tokens[formatProp.valueStart]!;
  if (valueToken.text !== "{") {
    return `${source.slice(0, valueToken.start)}{ "mode": "off" }${source.slice(tokens[formatProp.valueEnd]!.end)}`;
  }
  const nestedProps = propertiesOf(tokens, formatProp.valueStart);
  const mode = [...nestedProps].reverse().find((property) => property.key === "mode");
  if (mode === undefined) {
    const edit = insertProperty(tokens, formatProp.valueStart, nestedProps, `"mode": "off"`);
    return source.slice(0, edit.pos) + edit.insert + source.slice(edit.pos);
  }
  const start = tokens[mode.valueStart]!.start;
  const end = tokens[mode.valueEnd]!.end;
  if (source.slice(start, end) === '"off"') return undefined;
  return `${source.slice(0, start)}"off"${source.slice(end)}`;
}

/**
 * Turns omo's mutation-time autoformatter off for sessions whose cwd descends from `root`, preserving the existing
 * JSONC comments and trailing commas. The omo-senpi LSP hook forwards LSP formatting options (insertSpaces: false)
 * that override the repo's biome.jsonc; `formatOnMutation.mode = "off"` stops it before any formatter runs.
 */
export function ensureNoMutationFormat(root: string): boolean {
  const path = omoProjectConfigPath(root);
  if (path === undefined) return false;
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, { formatOnMutation: { mode: "off" } });
    return true;
  }
  const source = readFileSync(path, "utf8");
  let updated: string | undefined;
  try {
    updated = setModeOff(source);
  } catch (e) {
    throw new Refusal(
      `cannot update ${path}: ${e instanceof Error ? e.message : String(e)}; ` +
        `set formatOnMutation.mode to "off" there or remove the file`,
    );
  }
  if (updated === undefined) return false;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, updated, "utf8");
  renameSync(tmp, path);
  return true;
}

const contains = (parent: string, child: string): boolean => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Ensures every local dori session's cwd sees the formatter off: `doriHome` covers sessions whose cwd descends from
 * it, a worktrees root outside it gets its own config, and a session cwd outside both (a project checkout opened by
 * `dori up` or a non-worktree lane) gets a project `.omo/omo.json` in that cwd — omo walks up from the session cwd.
 */
export function ensureDoriOmoConfig(doriHome: string, worktrees: string | undefined, sessionCwd?: string): void {
  ensureNoMutationFormat(doriHome);
  if (worktrees !== undefined && !contains(doriHome, worktrees)) ensureNoMutationFormat(worktrees);
  if (
    sessionCwd !== undefined &&
    !contains(doriHome, sessionCwd) &&
    (worktrees === undefined || !contains(worktrees, sessionCwd))
  )
    ensureNoMutationFormat(sessionCwd);
}
