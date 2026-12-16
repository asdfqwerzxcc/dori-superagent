type Token = { readonly text: string; readonly start: number; readonly end: number };

/** Tokenizes JSONC: BOM, whitespace and comments are skipped; strings stay whole. */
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

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

const SECTION_KEYS = new Set(["[senpi]", "[native]"]);

function collectFormatProps(tokens: readonly Token[]): { readonly top: Property[]; readonly nested: Property[] } {
  const rootProps = propertiesOf(tokens, 0);
  const top = rootProps.filter((property) => property.key === "formatOnMutation");
  const nested: Property[] = [];
  const fmtIn = (openIndex: number): void => {
    if (tokens[openIndex]?.text !== "{") return;
    for (const property of propertiesOf(tokens, openIndex)) {
      if (property.key === "formatOnMutation") nested.push(property);
    }
  };
  for (const property of rootProps) {
    if (SECTION_KEYS.has(property.key)) fmtIn(property.valueStart);
    if (property.key !== "profiles" || tokens[property.valueStart]?.text !== "{") continue;
    for (const profile of propertiesOf(tokens, property.valueStart)) {
      if (tokens[profile.valueStart]?.text !== "{") continue;
      for (const entry of propertiesOf(tokens, profile.valueStart)) {
        if (entry.key === "formatOnMutation") nested.push(entry);
        else if (SECTION_KEYS.has(entry.key)) fmtIn(entry.valueStart);
      }
    }
  }
  return { top, nested };
}

type Edit = { readonly start: number; readonly end: number; readonly text: string };

function modeEdits(source: string, tokens: readonly Token[], property: Property): Edit[] {
  const start = tokens[property.valueStart]!.start;
  const end = tokens[property.valueEnd]!.end;
  if (tokens[property.valueStart]!.text !== "{") return [{ start, end, text: `{ "mode": "off" }` }];
  const nested = propertiesOf(tokens, property.valueStart);
  const modes = nested.filter((entry) => entry.key === "mode");
  if (modes.length === 0) {
    const edit = insertProperty(tokens, property.valueStart, nested, `"mode": "off"`);
    return [{ start: edit.pos, end: edit.pos, text: edit.insert }];
  }
  const edits: Edit[] = [];
  for (const mode of modes) {
    const from = tokens[mode.valueStart]!.start;
    const to = tokens[mode.valueEnd]!.end;
    if (source.slice(from, to) !== '"off"') edits.push({ start: from, end: to, text: '"off"' });
  }
  return edits;
}

/**
 * Returns the JSONC document with `formatOnMutation.mode = "off"` at the top level and at every effective override site
 * omo-senpi reads (the `[senpi]`/`[native]` harness sections and every named profile, including their sections).
 * Existing comments, BOM and trailing commas are preserved. Undefined means the file is already off.
 */
export function setFormatOnMutationOff(source: string): string | undefined {
  const tokens = tokenizeJsonc(source);
  if (tokens.length === 0) {
    const prefix = source !== "" && !/[\r\n]$/.test(source) ? `${source}\n` : source;
    return `${prefix}{ "formatOnMutation": { "mode": "off" } }\n`;
  }
  validateJsonc(tokens);
  if (tokens[0]?.text !== "{") throw new Error("expected a JSON object");
  const { top, nested } = collectFormatProps(tokens);
  const edits: Edit[] = [];
  if (top.length === 0) {
    const edit = insertProperty(tokens, 0, propertiesOf(tokens, 0), `"formatOnMutation": { "mode": "off" }`);
    edits.push({ start: edit.pos, end: edit.pos, text: edit.insert });
  }
  for (const property of [...top, ...nested]) edits.push(...modeEdits(source, tokens, property));
  if (edits.length === 0) return undefined;
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  for (const edit of edits) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

/** True when the document explicitly enables a non-off formatOnMutation at any effective override site. */
export function hasEnabledFormatOnMutation(source: string): boolean {
  const tokens = tokenizeJsonc(source);
  if (tokens.length === 0) return false;
  validateJsonc(tokens);
  const { top, nested } = collectFormatProps(tokens);
  for (const property of [...top, ...nested]) {
    if (tokens[property.valueStart]!.text !== "{") return true;
    const modes = propertiesOf(tokens, property.valueStart).filter((entry) => entry.key === "mode");
    const mode = modes.at(-1);
    if (mode === undefined) return true;
    const raw = source.slice(tokens[mode.valueStart]!.start, tokens[mode.valueEnd]!.end);
    try {
      if (JSON.parse(raw) !== "off") return true;
    } catch {
      return true;
    }
  }
  return false;
}
