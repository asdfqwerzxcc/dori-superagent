import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { up } from "../src/cli-up.ts";
import { World } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

describe("dori up pull profile", () => {
  test("pull mode keeps the full lead reference on disk and only extends the lead", async () => {
    const saved = process.env["DORI_PULL_CONTEXT"];
    try {
      process.env["DORI_PULL_CONTEXT"] = "1";
      const w = new World();
      const d = w.deps();
      await captureIo(async () => {
        await up(d, "/w");
        return 0;
      });
      const dir = join(d.store.root, "prompts");
      const lead = readFileSync(join(dir, "lead.md"), "utf8");
      const reference = join(dir, "lead-reference.md");
      expect(lead).toContain(reference);
      expect(lead).toContain("approval");
      const fullReference = readFileSync(reference, "utf8");
      expect(fullReference).toContain("QA sensitive screens");
      expect(fullReference).toContain("2 hours or 250000 tokens");
      expect(fullReference).toContain("3 hours or 400000 tokens");
      expect(fullReference).not.toContain("{{");
      expect(lead).not.toContain("QA sensitive screens");
      expect(lead).not.toContain("{{");
      const calls = w.calls.filter((c) => c.argv.join(" ").includes("context-extension.ts"));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.argv.join(" ")).toContain("lead.md");
    } finally {
      if (saved === undefined) delete process.env["DORI_PULL_CONTEXT"];
      else process.env["DORI_PULL_CONTEXT"] = saved;
    }
  });

  test("default lead prompt renders every ceiling placeholder", async () => {
    const saved = process.env["DORI_PULL_CONTEXT"];
    const savedPrompts = process.env["DORI_PROMPTS_DIR"];
    try {
      delete process.env["DORI_PULL_CONTEXT"];
      delete process.env["DORI_PROMPTS_DIR"];
      const w = new World();
      const d = w.deps();
      await captureIo(async () => {
        await up(d, "/w");
        return 0;
      });
      const lead = readFileSync(join(d.store.root, "prompts", "lead.md"), "utf8");
      expect(lead).toContain("2 hours or 250000 tokens");
      expect(lead).toContain("3 hours or 400000 tokens");
      expect(lead).not.toContain("{{");
    } finally {
      if (saved === undefined) delete process.env["DORI_PULL_CONTEXT"];
      else process.env["DORI_PULL_CONTEXT"] = saved;
      if (savedPrompts === undefined) delete process.env["DORI_PROMPTS_DIR"];
      else process.env["DORI_PROMPTS_DIR"] = savedPrompts;
    }
  });
});
