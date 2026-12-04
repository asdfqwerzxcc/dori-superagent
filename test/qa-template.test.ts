import { expect, test } from "bun:test";
import { join } from "node:path";

const QA_SECTIONS = [
  "QA runtime record",
  "QA deciding signals",
  "QA sensitive screens",
  "QA exposure report",
  "QA Slack cleanup",
] as const;

test.each(["examples/brief.md", "prompts/lead.md"])("%s has the required QA section headings", async (file) => {
  const text = await Bun.file(join(import.meta.dir, "..", file)).text();
  const headings = Array.from(text.matchAll(/^## (.+)$/gm), (match) => match[1]);
  expect(headings).toEqual(expect.arrayContaining(QA_SECTIONS));
});
