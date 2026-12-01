// A backlog brief names the checkout its work belongs to: a `repo:` line in the leading front-matter block, or one of
// the team paths a design / omo-stats / pairbridge brief carries. The loop starts the lane in that checkout, and a brief
// that names another team's repo is refused before the lane writes a file in the wrong tree.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const FRONT_MATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** The `repo:` value of a brief's leading `---` front-matter block, unquoted; undefined when the block or key is absent. */
export function briefRepo(text: string): string | undefined {
  const block = FRONT_MATTER.exec(text)?.[1];
  if (block === undefined) return undefined;
  for (const line of block.split(/\r?\n/)) {
    const value = /^\s*repo\s*:\s*(.*?)\s*$/.exec(line)?.[1];
    if (value) return value.replace(/^(["'])(.*)\1$/, "$2");
  }
  return undefined;
}

/** The checkout a brief file points a lane at: its front-matter `repo:` line resolved beside the brief (absolute paths
 * pass through), else the team checkout its body declares. A bare `teams/<team>` declaration resolves against `home`;
 * a drive, root or relative path resolves as written (beside the brief). An unreadable brief has no hint; startLane
 * reports the missing file and a missing checkout in its own words. Without `home` only the front-matter key counts. */
export function repoHintFromBrief(file: string, home?: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const hint = briefRepo(text);
  if (hint !== undefined) return resolve(dirname(file), hint);
  if (home === undefined) return undefined;
  const declared = briefRepoDeclaration(text);
  if (declared?.hint === undefined) return undefined;
  return declared.path.startsWith("teams/") ? resolve(home, declared.path) : resolve(dirname(file), declared.path);
}

/** The team checkout a brief names, with the marker that named it and the origin repo that also identifies it. */
export type BriefRepoHint = { readonly marker: string; readonly repo: string; readonly origin: string };

/** A body declaration: the path token as the brief wrote it, with the team hint it names when it names one. */
export type BriefRepoDeclaration = { readonly path: string; readonly hint?: BriefRepoHint };

// Only these paths bind a brief to a repo today. `ds-v4/` is the design system's directory inside `teams/design`.
const HINTS: readonly (BriefRepoHint & { readonly re: RegExp })[] = [
  { re: /ds-v4\//, marker: "ds-v4/", repo: "teams/design", origin: "dori-design-system" },
  { re: /teams\/design(?![\w-])/, marker: "teams/design", repo: "teams/design", origin: "dori-design-system" },
  { re: /teams\/omo-stats(?![\w-])/, marker: "teams/omo-stats", repo: "teams/omo-stats", origin: "omo-stats" },
  { re: /teams\/pairbridge(?![\w-])/, marker: "teams/pairbridge", repo: "teams/pairbridge", origin: "pairbridge" },
];

// A fenced block opens at up to three spaces and three or more backticks or tildes; its closer is the same character at
// least as long (CommonMark), so a four-tick block is not closed by three.
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;
// A body declaration is exactly one line at column 0: `Repo:` or `repo:` and one plain path token. Lists, quotes,
// indented or fenced lines, markup and URLs are not declarations, so no other shape is parsed.
const DECLARATION = /^(?:Repo|repo):[ \t]*(\S+)/;
const DECLARED_START = /^(?:\.{1,2}\/|\/|[A-Za-z]:|teams\/)/;
const DECLARED_MARKUP = /[`*[\]()<>]/;

/** `text` without fenced blocks: a block closes at a fence of the same character at least as long as its opener, and an
 * unclosed block runs to the end of the text. */
function withoutFences(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN.exec(lines[i] ?? "")?.[1];
    if (open === undefined) {
      out.push(lines[i] ?? "");
      continue;
    }
    let close = i + 1;
    for (; close < lines.length; close++) {
      const run = FENCE_CLOSE.exec(lines[close] ?? "")?.[1];
      if (run !== undefined && run[0] === open[0] && run.length >= open.length) break;
    }
    out.push("");
    i = close;
  }
  return out.join("\n");
}

/** `text` with blockquote lines and their lazy continuations blanked out: a `Repo:` line there is an example. */
const withoutQuotes = (text: string): string => {
  const out: string[] = [];
  let quote = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") quote = false;
    else if (/^\s*>/.test(line)) quote = true;
    out.push(quote ? "" : line);
  }
  return out.join("\n");
};

/** `text` with fenced blocks, HTML comments (also unclosed), `<pre>` blocks and inline code spans blanked out: a `Repo:`
 * line in any of them is an example, not a declaration. Other containers are not modeled; this scan stays lexical. */
const withoutExamples = (text: string): string =>
  withoutQuotes(
    withoutFences(text)
      .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
      .replace(/<pre[\s\S]*?(?:<\/pre>|$)/gi, "")
      .replace(/(`+)[\s\S]*?\1/g, " "),
  );

/** The path a declaration token names, with a trailing period or comma dropped; undefined for markup, a protocol-relative
 * or scheme URL, or a token that does not start at a drive, root, `teams/` or a relative `.`/`..`. */
const declaredPath = (token: string): string | undefined => {
  const path = token.replace(/[.,]$/, "");
  if (DECLARED_MARKUP.test(path) || path.startsWith("//") || path.includes("://") || !DECLARED_START.test(path))
    return undefined;
  return path;
};

/** The team hint a declared path names, matched at a path boundary so `myteams/design` is not `teams/design`. */
const hintOfPath = (path: string): BriefRepoHint | undefined => {
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  const found = HINTS.find((hint) => new RegExp(`(^|/)${hint.re.source}`).test(normalized));
  return found === undefined ? undefined : { marker: found.marker, repo: found.repo, origin: found.origin };
};

/** The team checkout a brief's body declares on a column-0 `Repo:` line, and only when every declaration names the same
 * team or path. The scan is purely lexical: lists, quotes (including lazy continuations), indented lines, markup, URLs,
 * fenced blocks, HTML comments, `<pre>` blocks and code spans (including multi-line spans) are blanked or rejected. A
 * declaration that names no supported team is returned without a hint so the loop can refuse it. */
export function briefRepoDeclaration(text: string): BriefRepoDeclaration | undefined {
  const declared = new Map<string, BriefRepoDeclaration>();
  for (const line of withoutExamples(text.replace(FRONT_MATTER, "")).split(/\r?\n/)) {
    const token = DECLARATION.exec(line)?.[1];
    if (token === undefined) continue;
    const path = declaredPath(token);
    if (path === undefined) continue;
    const hint = hintOfPath(path);
    const key = hint?.repo ?? path;
    if (!declared.has(key)) declared.set(key, hint === undefined ? { path } : { path, hint });
  }
  return declared.size === 1 ? [...declared.values()][0] : undefined;
}

/** The path a brief file's body declares that names no supported team, or undefined when it binds a team or declares no
 * checkout. The loop refuses it instead of starting the lane in the default cwd. */
export function unboundRepoFromBrief(file: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const declared = briefRepoDeclaration(text);
  return declared !== undefined && declared.hint === undefined ? declared.path : undefined;
}

/** The team checkout a brief's text names anywhere outside the front matter, whichever marker it uses; undefined when it
 * names none. This is the guard's reading: a code span, a fenced block or running prose still counts, because a refusal
 * is safer than a wrong checkout. */
export function briefRepoHint(text: string): BriefRepoHint | undefined {
  const body = text.replace(FRONT_MATTER, "").replace(/\\/g, "/").toLowerCase();
  const found = HINTS.find((hint) => hint.re.test(body));
  return found === undefined ? undefined : { marker: found.marker, repo: found.repo, origin: found.origin };
}

/** True when `checkout` is `path` itself or a directory that contains it. */
export function containsPath(checkout: string, path: string): boolean {
  const root = checkout.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const target = path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return target === root || target.startsWith(`${root}/`);
}

/** The repository name in a remote URL: the last path segment without a trailing `.git`. */
const originRepo = (url: string): string | undefined =>
  url
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split("/")
    .pop()
    ?.toLowerCase() || undefined;

/** True when the checkout's `origin` is the team repo. The path is never the identity: a nested checkout can fake it. */
export function matchesTeamRepo(hint: BriefRepoHint, origin?: string): boolean {
  return origin !== undefined && originRepo(origin) === hint.origin;
}

/** What a starting lane knows about its checkout: the brief, its cwd, the git toplevel and the declared repo. */
export type RepoCheck = {
  readonly brief: string;
  readonly cwd: string;
  /** The git toplevel of `cwd`, or undefined when git found no repository. */
  readonly repo?: string;
  /** The `origin` remote URL of `repo`, when it has one. */
  readonly origin?: string;
  /** The checkout `--repo` or the brief's `repo:` line names, absolute. */
  readonly declared?: string;
};

/**
 * The refusal text for a lane about to start, else undefined. A declared repo must be a real git checkout containing
 * the lane's cwd; a brief that names a team repo passes only when the git toplevel's `origin` is that repo, so neither
 * a path suffix nor a hint can excuse a nested or wrong checkout. The team check runs whether or not a hint was
 * declared.
 */
export function laneRepoRefusal(check: RepoCheck): string | undefined {
  const cwd = check.cwd;
  if (check.declared !== undefined && (check.repo === undefined || !containsPath(check.repo, cwd)))
    return (
      `refusing to start: repo hint ${check.declared} is not a git checkout (git found no repository at ${cwd}); ` +
      `the lane was not started and nothing was written`
    );
  const team = briefRepoHint(check.brief);
  if (team !== undefined && !matchesTeamRepo(team, check.origin))
    return (
      `refusing to start: a brief that names ${team.marker} belongs to ${team.repo} (origin ${team.origin}), ` +
      `but this lane's checkout ${check.repo ?? cwd} has origin ${check.origin ?? "none"}\n` +
      `point --repo / the brief's "repo:" line at a checkout whose git origin is ${team.origin}, or fix that origin`
    );
  if (check.declared !== undefined && !containsPath(check.declared, cwd))
    return (
      `refusing to start: the brief declares repo ${check.declared}, but this lane would work in ${cwd}\n` +
      `start the lane in the declared checkout, or point --repo and the brief's repo: line at this one`
    );
  return undefined;
}
