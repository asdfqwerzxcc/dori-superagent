import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shq } from "./delivery.ts";
import { type Deps, prompt } from "./harness.ts";
import { CEILING_VARS } from "./worker-limits.ts";

const enabled = () => process.env["DORI_PULL_CONTEXT"] === "1" && !process.env["DORI_PROMPTS_DIR"];
export function leadPrompt(d: Deps) {
  const full = prompt("lead.md", { dori: d.doriCmd, ...CEILING_VARS });
  if (!enabled()) return full;
  const folder = join(d.store.root, "prompts");
  mkdirSync(folder, { recursive: true });
  const reference = join(folder, "lead-reference.md");
  writeFileSync(reference, full);
  return prompt("lead-pull.md", { dori: d.doriCmd, reference, ...CEILING_VARS });
}
export function leadAgent(d: Deps) {
  const extension = join(import.meta.dir, "..", "skills", "dori-mode", "scripts", "src", "context-extension.ts");
  return enabled() ? d.agentCmd + " --extension " + shq(extension) : d.agentCmd;
}
