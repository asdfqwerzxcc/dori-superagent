import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backlogAdd } from "../src/backlog.ts";
import { briefRepoDeclaration } from "../src/brief-repo.ts";
import { loopTick } from "../src/loop.ts";
import { fakeGit } from "./fake-git.ts";
import type { World } from "./fake.ts";
import { setup } from "./loop-setup.ts";

const writeBrief = (path: string, text: string): void => writeFileSync(path, `${text}\nPlacement: none\n`);

const DESIGN_ORIGIN = "https://github.com/asdfqwerzxcc/dori-design-system.git";
const OMO_STATS_ORIGIN = "https://github.com/asdfqwerzxcc/omo-stats.git";
const PAIRBRIDGE_ORIGIN = "https://github.com/asdfqwerzxcc/pairbridge.git";

/** fakeGit with a per-path toplevel and origin, so identity is the remote and never a path suffix. */
function gitAtCwd(w: World, origins: Record<string, string> = {}): void {
  const head = "a".repeat(40);
  const inner = w.git;
  w.git = (argv, stdin) => {
    const cwd = argv[0] === "-C" ? argv[1] : undefined;
    const args = argv[0] === "-C" ? argv.slice(2) : argv;
    if (args[0] === "rev-parse" && args.includes("--show-toplevel")) return { code: 0, stdout: `${cwd}\n` };
    if (args[0] === "rev-parse" && args[1] === "HEAD") return { code: 0, stdout: `${head}\n` };
    if (args[0] === "remote" && args[1] === "get-url") {
      const url = cwd === undefined ? undefined : origins[cwd];
      if (url !== undefined) return { code: 0, stdout: `${url}\n` };
      return { code: 2, stdout: "", stderr: "no such remote" };
    }
    return inner(argv, stdin);
  };
}

describe("backlog body declarations", () => {
  for (const [team, origin] of [
    ["design", DESIGN_ORIGIN],
    ["omo-stats", OMO_STATS_ORIGIN],
    ["pairbridge", PAIRBRIDGE_ORIGIN],
  ] as const)
    test(`a brief whose body declares ${team} starts its lane in that checkout`, async () => {
      const { w, d } = setup();
      const repo = join(d.store.root, "teams", team);
      mkdirSync(repo, { recursive: true });
      const brief = join(d.store.root, `${team}-body.md`);
      writeBrief(brief, `# Work\n\nRepo: ${repo} (clone if missing).\n`);
      const item = backlogAdd(d, `${team}-body`, brief, { cwd: d.store.root });
      expect(item.repo).toBeUndefined();
      fakeGit(w, { head: "a".repeat(40) });
      gitAtCwd(w, { [repo]: origin });
      const run = await loopTick(d, { force: true });
      expect(run.started).toEqual([`${team}-body (p5)`]);
      const lane = d.store.lane(`${team}-body`)!;
      expect(lane.cwd).toBe(repo);
      expect(lane.repo).toBe(repo);
      expect(d.store.item(`${team}-body`)!.log.at(-1)).toMatchObject({
        kind: "start",
        text: `lane opened by the hourly loop (repo=${repo})`,
      });
    });

  test("a bare teams path resolves against the harness home", async () => {
    const { w, d } = setup();
    const repo = join(d.store.root, "teams", "design");
    mkdirSync(repo, { recursive: true });
    const brief = join(d.store.root, "bare-team.md");
    writeBrief(brief, "# Work\n\nRepo: teams/design\n");
    backlogAdd(d, "bare-team", brief, { cwd: d.store.root });
    fakeGit(w, { head: "a".repeat(40) });
    gitAtCwd(w, { [repo]: DESIGN_ORIGIN });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual(["bare-team (p5)"]);
    expect(d.store.lane("bare-team")!.cwd).toBe(repo);
  });

  test("an absolute declaration resolves where it points, not under the harness home", async () => {
    const { w, d } = setup();
    const custom = join(d.store.root, "other", "teams", "pairbridge");
    mkdirSync(custom, { recursive: true });
    const brief = join(d.store.root, "custom-abs.md");
    writeBrief(brief, `# Device\n\nRepo: ${custom}\n`);
    backlogAdd(d, "custom-abs", brief, { cwd: d.store.root });
    fakeGit(w, { head: "a".repeat(40) });
    gitAtCwd(w, { [custom]: PAIRBRIDGE_ORIGIN });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual(["custom-abs (p5)"]);
    expect(d.store.lane("custom-abs")!.cwd).toBe(custom);
  });

  test("a relative body path resolves beside the stored brief copy, not the author's file", async () => {
    const { w, d } = setup();
    const repo = join(d.store.root, "teams", "design");
    mkdirSync(repo, { recursive: true });
    const author = join(d.store.root, "elsewhere", "deep");
    mkdirSync(author, { recursive: true });
    const brief = join(author, "rel.md");
    writeBrief(brief, "# Work\n\nRepo: ../teams/design\n");
    backlogAdd(d, "rel-copy", brief, { cwd: d.store.root });
    fakeGit(w, { head: "a".repeat(40) });
    gitAtCwd(w, { [repo]: DESIGN_ORIGIN });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual(["rel-copy (p5)"]);
    expect(d.store.lane("rel-copy")!.cwd).toBe(repo);
  });

  test("a declaration whose checkout is missing is refused before a lane", async () => {
    const { d } = setup();
    const missing = join(d.store.root, "elsewhere", "teams", "design");
    const brief = join(d.store.root, "custom-missing.md");
    writeBrief(brief, `# Card\n\nRepo: ${missing}\n`);
    backlogAdd(d, "custom-missing", brief, { cwd: d.store.root });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual([]);
    expect(run.findings.find((f) => f.startsWith("start custom-missing failed"))).toContain(`no directory ${missing}`);
    expect(d.store.lane("custom-missing")).toBeUndefined();
  });

  test("a body Repo: line naming no team is refused instead of starting in the default cwd", async () => {
    const { d } = setup();
    const brief = join(d.store.root, "unbound.md");
    writeBrief(brief, "# Notes\n\nRepo: /srv/myrepo\n");
    backlogAdd(d, "unbound", brief, { cwd: d.store.root });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual([]);
    const finding = run.findings.find((f) => f.startsWith("start unbound failed"));
    expect(finding).toContain("declares repo /srv/myrepo");
    expect(finding).toContain("no supported team checkout");
    expect(d.store.lane("unbound")).toBeUndefined();
  });

  test("a harness brief that merely discusses team markers does not start in a team checkout", async () => {
    const { w, d } = setup();
    const design = join(d.store.root, "teams", "design");
    mkdirSync(design, { recursive: true });
    const brief = join(d.store.root, "footgun.md");
    writeBrief(
      brief,
      '# Brief repo hint: any "ds-v4/" mention binds the lane to teams/design\n\n' +
        "A brief for teams/omo-stats that mentions the vendored ds-v4/ folder is refused.\n",
    );
    backlogAdd(d, "footgun", brief, { cwd: d.store.root });
    fakeGit(w, { head: "a".repeat(40) });
    gitAtCwd(w, { [design]: DESIGN_ORIGIN });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual([]);
    expect(run.findings.find((f) => f.startsWith("start footgun failed"))).toContain("names ds-v4/");
    expect(d.store.lane("footgun")).toBeUndefined();
  });

  test("a fence closes at a longer run and a declaration after it still binds", async () => {
    const { w, d } = setup();
    const repo = join(d.store.root, "teams", "omo-stats");
    mkdirSync(repo, { recursive: true });
    const brief = join(d.store.root, "fence-close.md");
    writeBrief(brief, `# Notes\n\n\`\`\`\nan example\n\`\`\`\`\nRepo: ${repo}\n`);
    backlogAdd(d, "fence-close", brief, { cwd: d.store.root });
    fakeGit(w, { head: "a".repeat(40) });
    gitAtCwd(w, { [repo]: OMO_STATS_ORIGIN });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual(["fence-close (p5)"]);
    expect(d.store.lane("fence-close")!.cwd).toBe(repo);
  });

  test("a body hint whose team checkout is missing names the team, the clone path and --repo", async () => {
    const { d } = setup();
    const missing = join(d.store.root, "teams", "pairbridge");
    const brief = join(d.store.root, "missing-team.md");
    writeBrief(brief, `# Device\n\nRepo: ${missing}\n`);
    backlogAdd(d, "missing-team", brief, { cwd: d.store.root });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual([]);
    const finding = run.findings.find((f) => f.startsWith("start missing-team failed"));
    expect(finding).toContain("the brief names teams/pairbridge");
    expect(finding).toContain("clone that checkout into");
    expect(finding).toContain("--repo");
    expect(d.store.lane("missing-team")).toBeUndefined();
  });

  test("a front-matter repo wins over a body declaration", async () => {
    const { w, d } = setup();
    const front = join(d.store.root, "design-clone");
    mkdirSync(front, { recursive: true });
    const body = join(d.store.root, "teams", "design");
    mkdirSync(body, { recursive: true });
    const brief = join(d.store.root, "precedence.md");
    writeBrief(brief, `---\nrepo: ${front}\n---\n\n# Card\n\nRepo: ${body}\n`);
    backlogAdd(d, "precedence", brief, { cwd: d.store.root });
    fakeGit(w, { head: "a".repeat(40) });
    gitAtCwd(w, { [front]: DESIGN_ORIGIN });
    const run = await loopTick(d, { force: true });
    expect(run.started).toEqual(["precedence (p5)"]);
    expect(d.store.lane("precedence")!.cwd).toBe(front);
  });
});

describe("brief body declarations", () => {
  const cases: readonly [name: string, text: string, repo: string | undefined][] = [
    [
      "does not bind a brief that only discusses markers",
      '# any "ds-v4/" mention binds teams/design\n\nA brief for teams/omo-stats that mentions ds-v4/.\n',
      undefined,
    ],
    ["does not bind a Repo: line indented four spaces", "    Repo: teams/design\n", undefined],
    [
      "does not bind a Repo: line inside a fence after a list entry",
      "1. Example:\n```\nRepo: teams/design\n```\n",
      undefined,
    ],
    ["does not bind a URL", "Repo: https://example.com/teams/design\n", undefined],
    ["does not bind a protocol-relative URL", "Repo: //example.com/teams/design\n", undefined],
    [
      "does not bind a Repo: line after a blockquote lazy continuation",
      "> An example\nRepo: teams/design\n",
      undefined,
    ],
    ["does not bind a Repo: line inside a <pre> block", "<pre>\nRepo: teams/design\n</pre>\n", undefined],
    ["does not bind a Repo: line inside an unclosed HTML comment", "<!--\nRepo: teams/design\n", undefined],
    ["does not bind a Repo: line inside a multi-line code span", "The marker is `\nRepo: teams/design\n`\n", undefined],
    ["does not bind a Repo: line inside an HTML comment", "<!--\nRepo: teams/design\n-->\n", undefined],
    ["does not bind a markdown link", "Repo: [teams/design](https://example.com)\n", undefined],
    ["does not bind bold markup", "Repo: **teams/design**\n", undefined],
    ["does not bind a backticked path", "Repo: `teams/design`\n", undefined],
    ["does not bind a lookalike prefix", "Repo: myteams/design\n", undefined],
    ["does not bind two declarations for different teams", "Repo: teams/design\nRepo: teams/omo-stats\n", undefined],
    ["binds a column-0 teams path", "Repo: teams/design\n", "teams/design"],
    ["binds a Repo: line after a blank line ends a quote", "> An example\n\nRepo: teams/design\n", "teams/design"],
    ["binds a relative path and drops a trailing comma", "repo: ./teams/design, branch off main\n", "teams/design"],
    [
      "binds a drive path and drops a trailing period",
      "Repo: C:/work/teams/omo-stats. Land after #21.\n",
      "teams/omo-stats",
    ],
    ["binds an absolute path", "Repo: /srv/teams/pairbridge\n", "teams/pairbridge"],
    ["binds a parent-relative path", "Repo: ../teams/design\n", "teams/design"],
  ];
  for (const [name, text, repo] of cases) test(name, () => expect(briefRepoDeclaration(text)?.hint?.repo).toBe(repo));
});
