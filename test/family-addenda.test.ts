import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { main } from "../src/cli.ts";
import { familyAddendum } from "../src/family-addendum.ts";
import { prompt } from "../src/harness.ts";
import { startLane } from "../src/lanes.ts";
import { migrate } from "../src/migrate.ts";
import { FAMILIES, familyOf, HIGH_CATEGORIES } from "../src/prompt-families.ts";
import { laneContract } from "../src/review-text.ts";
import { CEILING_VARS } from "../src/worker-limits.ts";
import { setup } from "./harness-setup.ts";
import { setup as loopSetup } from "./loop-setup.ts";
import { clearGroupEnv, withEnv } from "./lanes-setup.ts";
import { migrateWorld } from "./migrate-setup.ts";
import { tempDir } from "./temp-registry.ts";

const ROOT = resolve(import.meta.dir, "..");
const FAMILY_DIR = join(ROOT, "prompts", "families");
const DEEPSEEK = "opencode-go/deepseek-v4.1-flash";
const FOOTER = "## Lane rules (added by dori";
const ADDENDUM = "## Family addendum: deepseek";

const withoutSince = (text: string): string => text.replace(/^<!-- since: [^>]*-->\s*\n+/, "").trimEnd();

describe("family addenda", () => {
  test("a deepseek lane gets its family file after the lane footer, and the family is logged once", async () => {
    const { d, brief } = setup();
    const lane = await startLane(d, "tuned", brief, {
      group: "w1",
      model: DEEPSEEK,
      category: "unspecified-low",
    });
    const text = await Bun.file(lane.brief).text();
    const file = withoutSince(readFileSync(join(FAMILY_DIR, "deepseek.md"), "utf8"));
    expect(text.indexOf(FOOTER)).toBeGreaterThan(-1);
    expect(text.indexOf(ADDENDUM)).toBeGreaterThan(text.indexOf(FOOTER));
    expect(text.trimEnd().endsWith(file)).toBe(true);
    expect(text).not.toContain("<!-- since:");
    expect(lane.model).toBe(DEEPSEEK);
    expect(lane.category).toBe("unspecified-low");
    expect(lane.addendum).toBe("deepseek");
    expect(lane.log[0]!.text).toContain("family addendum: deepseek");
    expect(JSON.stringify(lane).match(/family addendum/g)).toHaveLength(1);
  });

  test.each([...HIGH_CATEGORIES])("category %s gets goals, not an addendum", async (category) => {
    const { d, brief } = setup();
    const lane = await startLane(d, `high-${category}`, brief, { group: "w1", model: DEEPSEEK, category });
    const text = await Bun.file(lane.brief).text();
    expect(text).toContain(FOOTER);
    expect(text).not.toContain("## Family addendum");
    expect(lane.category).toBe(category);
    expect(lane.addendum).toBeUndefined();
    expect(lane.log[0]!.text).not.toContain("family addendum");
  });

  test("an unknown family and a lane with no model are both no-ops", async () => {
    const { d, brief } = setup();
    const unknown = await startLane(d, "unknown-family", brief, { group: "w1", model: "acme/mystery-1" });
    expect(await Bun.file(unknown.brief).text()).not.toContain("## Family addendum");
    expect(unknown.model).toBe("acme/mystery-1");
    expect(unknown.addendum).toBeUndefined();
    expect(unknown.log[0]!.text).not.toContain("family addendum");
    const plain = await startLane(d, "no-model", brief, { group: "w1" });
    expect(await Bun.file(plain.brief).text()).not.toContain("## Family addendum");
    expect(plain.model).toBeUndefined();
    expect(plain.category).toBeUndefined();
    expect(plain.addendum).toBeUndefined();
  });

  test("a lane started through the CLI with --model runs that model and gets the addendum", async () => {
    const { w, d, brief } = setup();
    await withEnv(clearGroupEnv, async () => {
      expect(
        await main(["start", "cli-tuned", "--brief", brief, "--model", DEEPSEEK, "--category", "unspecified-low"], d),
      ).toBe(0);
    });
    const lane = d.store.lane("cli-tuned")!;
    const ran = w.panes.get(lane.paneId)!.ran[0]!;
    expect(ran).toContain("--model");
    expect(ran).toContain(DEEPSEEK);
    expect(await Bun.file(lane.brief).text()).toContain(ADDENDUM);
    expect(lane.addendum).toBe("deepseek");
  });

  test("the hourly loop passes laneModel/laneCategory from config.json", async () => {
    const { d, add, tick } = loopSetup();
    writeFileSync(
      join(d.store.root, "config.json"),
      JSON.stringify({ laneModel: DEEPSEEK, laneCategory: "unspecified-low" }),
    );
    add("loop-tuned");
    await tick();
    const lane = d.store.lane("loop-tuned")!;
    expect(lane.model).toBe(DEEPSEEK);
    expect(lane.category).toBe("unspecified-low");
    expect(lane.addendum).toBe("deepseek");
    expect(await Bun.file(lane.brief).text()).toContain(ADDENDUM);
  });

  test("a migrated lane keeps its addendum and carries its model", async () => {
    const { w, d, lane, opts } = migrateWorld();
    d.store.saveLane({ ...lane, model: DEEPSEEK, addendum: "deepseek" });
    expect(await migrate(d, { lane: "k" }, opts())).toBe(0);
    const start = w.hc.sent[0]!.text;
    expect(start).toContain("--model");
    expect(start).toContain(DEEPSEEK);
    const handoff = /Read your brief at (\S+) and execute it/.exec(start)![1]!;
    const text = readFileSync(handoff, "utf8");
    expect(text).toContain(ADDENDUM);
    expect(text).not.toContain("<!-- since:");
    expect(d.store.lane("k")!.addendum).toBe("deepseek");
  });

  test("the model string decides the family, last path segment first", () => {
    expect(familyOf(DEEPSEEK)).toBe("deepseek");
    expect(familyOf("glm-5.3-flash")).toBe("glm");
    expect(familyOf("moonshot/kimi-k2")).toBe("kimi");
    expect(familyOf("qwen3-coder")).toBe("qwen");
    expect(familyOf("openai/gpt-5.2")).toBe("gpt");
    expect(familyOf("anthropic/claude-opus-4-5")).toBe("claude");
    expect(familyOf("deepseek-provider/qwen3")).toBe("qwen");
    expect(familyOf("openai/claude-proxy/deepseek-v4")).toBe("deepseek");
    for (const model of [undefined, "", "acme/mystery-1"]) expect(familyOf(model)).toBeUndefined();
  });

  test("every family file carries its since marker and 3-6 host-neutral instructions", () => {
    for (const family of FAMILIES) {
      const text = readFileSync(join(FAMILY_DIR, `${family}.md`), "utf8");
      expect(text).toContain(`## Family addendum: ${family}`);
      expect(text).toMatch(/<!-- since: [0-9a-f]{7,40}( \(initial baseline, no pair yet\))? -->/);
      expect(text).not.toContain("{{");
      expect(text).not.toMatch(/windows|powershell|herdr|\bomo\b|\bdori\b/i);
      const instructions = text.split("\n").filter((line) => /^\d+\. /.test(line));
      expect(instructions.length).toBeGreaterThanOrEqual(3);
      expect(instructions.length).toBeLessThanOrEqual(6);
    }
  });

  test("an unreadable family file is a no-op, not a start failure", async () => {
    const root = tempDir("dori-families-");
    mkdirSync(join(root, "families", "deepseek.md"), { recursive: true });
    await withEnv({ DORI_PROMPTS_DIR: root }, async () => {
      expect(familyAddendum(DEEPSEEK, undefined)).toBeUndefined();
    });
  });

  test("the reviewer contract excludes the family addendum", () => {
    const brief =
      "Fix it.\n\n## Lane rules (added by dori for lane `k`)\n\nrules\n\n## Family addendum: deepseek\n\n1. tune";
    expect(laneContract(brief)).toBe("Fix it.\n\n## Lane rules (added by dori for lane `k`)\n\nrules");
    expect(laneContract("plain brief")).toBe("plain brief");
  });

  test("the lane footer and lane review prose name every exported high category", () => {
    const laneFooter = prompt("lane-footer.md", { key: "k", dori: "dori", ...CEILING_VARS });
    const reviewLane = prompt("review-lane.md", {
      key: "k",
      tip: "t",
      base: "b",
      brief: "brief",
      diff: "d",
      diffPath: "p",
      verdictPath: "v",
      checkout: "c",
      ...CEILING_VARS,
    });
    const lead = readFileSync(join(ROOT, "prompts", "lead.md"), "utf8");
    const docs = readFileSync(join(ROOT, "docs", "prompts.md"), "utf8");
    for (const category of HIGH_CATEGORIES) {
      expect(laneFooter).toContain(`\`${category}\``);
      expect(reviewLane).toContain(`\`${category}\``);
      expect(lead).toContain(`\`${category}\``);
      expect(docs).toContain(`\`${category}\``);
    }
  });

  test("docs/prompts.md states the baseline, the since marker, the metric and the revert", () => {
    const doc = readFileSync(join(ROOT, "docs", "prompts.md"), "utf8");
    expect(doc).toContain("same brief set");
    expect(doc).toContain("initial baseline");
    expect(doc).toContain("<!-- since: <sha>");
    expect(doc).toContain("family-metric.ts");
    expect(doc).toContain("roundsToClear");
    expect(doc).toContain("git revert");
    expect(readFileSync(join(ROOT, "docs", "README.md"), "utf8")).toContain("[prompts.md](prompts.md)");
  });
});
