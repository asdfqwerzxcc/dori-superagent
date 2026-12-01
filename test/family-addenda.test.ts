import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startLane } from "../src/lanes.ts";
import { migrate } from "../src/migrate.ts";
import { FAMILIES, familyOf } from "../src/prompt-families.ts";
import { setup } from "./harness-setup.ts";
import { migrateWorld } from "./migrate-setup.ts";

const ROOT = resolve(import.meta.dir, "..");
const FAMILY_DIR = join(ROOT, "prompts", "families");
const DEEPSEEK = "opencode-go/deepseek-v4.1-flash";
const FOOTER = "## Lane rules (added by dori";
const ADDENDUM = "## Family addendum: deepseek";

describe("family addenda", () => {
  test("a deepseek lane gets its family file after the lane footer, and the family is logged once", async () => {
    const { d, brief } = setup();
    const lane = await startLane(d, "tuned", brief, {
      group: "w1",
      model: DEEPSEEK,
      category: "unspecified-low",
    });
    const text = await Bun.file(lane.brief).text();
    const file = readFileSync(join(FAMILY_DIR, "deepseek.md"), "utf8").trimEnd();
    expect(text.indexOf(FOOTER)).toBeGreaterThan(-1);
    expect(text.indexOf(ADDENDUM)).toBeGreaterThan(text.indexOf(FOOTER));
    expect(text.trimEnd().endsWith(file)).toBe(true);
    expect(lane.model).toBe(DEEPSEEK);
    expect(lane.category).toBe("unspecified-low");
    expect(lane.log[0]!.text).toContain("family addendum: deepseek");
    expect(JSON.stringify(lane).match(/family addendum/g)).toHaveLength(1);
  });

  test.each(["deep-high", "ultrabrain", "architect"])("category %s gets goals, not an addendum", async (category) => {
    const { d, brief } = setup();
    const lane = await startLane(d, `high-${category}`, brief, { group: "w1", model: DEEPSEEK, category });
    const text = await Bun.file(lane.brief).text();
    expect(text).toContain(FOOTER);
    expect(text).not.toContain("## Family addendum");
    expect(lane.category).toBe(category);
    expect(lane.log[0]!.text).not.toContain("family addendum");
  });

  test("an unknown family and a lane with no model are both no-ops", async () => {
    const { d, brief } = setup();
    const unknown = await startLane(d, "unknown-family", brief, { group: "w1", model: "acme/mystery-1" });
    expect(await Bun.file(unknown.brief).text()).not.toContain("## Family addendum");
    expect(unknown.model).toBe("acme/mystery-1");
    expect(unknown.log[0]!.text).not.toContain("family addendum");
    const plain = await startLane(d, "no-model", brief, { group: "w1" });
    expect(await Bun.file(plain.brief).text()).not.toContain("## Family addendum");
    expect(plain.model).toBeUndefined();
    expect(plain.category).toBeUndefined();
  });

  test("a migrated lane keeps its family addendum in the handoff footer", async () => {
    const { w, d, lane, opts } = migrateWorld();
    d.store.saveLane({ ...lane, model: DEEPSEEK });
    expect(await migrate(d, { lane: "k" }, opts())).toBe(0);
    const start = w.hc.sent[0]!.text;
    const handoff = /Read your brief at (\S+) and execute it/.exec(start)![1]!;
    expect(readFileSync(handoff, "utf8")).toContain(ADDENDUM);
  });

  test("the model string decides the family", () => {
    expect(familyOf(DEEPSEEK)).toBe("deepseek");
    expect(familyOf("glm-5.3-flash")).toBe("glm");
    expect(familyOf("moonshot/kimi-k2")).toBe("kimi");
    expect(familyOf("qwen3-coder")).toBe("qwen");
    expect(familyOf("openai/gpt-5.2")).toBe("gpt");
    expect(familyOf("anthropic/claude-opus-4-5")).toBe("claude");
    for (const model of [undefined, "", "acme/mystery-1"]) expect(familyOf(model)).toBeUndefined();
  });

  test("every family file carries its since marker and 3-6 host-neutral instructions", () => {
    for (const family of FAMILIES) {
      const text = readFileSync(join(FAMILY_DIR, `${family}.md`), "utf8");
      expect(text).toContain(`## Family addendum: ${family}`);
      expect(text).toMatch(/<!-- since: [0-9a-f]{7,40} -->/);
      expect(text).not.toContain("{{");
      expect(text).not.toMatch(/windows|powershell|herdr|\bomo\b|\bdori\b/i);
      const instructions = text.split("\n").filter((line) => /^\d+\. /.test(line));
      expect(instructions.length).toBeGreaterThanOrEqual(3);
      expect(instructions.length).toBeLessThanOrEqual(6);
    }
  });

  test("docs/prompts.md states the keep rule, the since marker and the revert", () => {
    const doc = readFileSync(join(ROOT, "docs", "prompts.md"), "utf8");
    expect(doc).toContain("same brief set");
    expect(doc).toContain("<!-- since: <sha> -->");
    expect(doc).toContain("family-metric.ts");
    expect(doc).toContain("roundsToClear");
    expect(doc).toContain("git revert");
    expect(readFileSync(join(ROOT, "docs", "README.md"), "utf8")).toContain("[prompts.md](prompts.md)");
  });
});
