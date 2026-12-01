import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promptsDir } from "./harness.ts";
import { familyOf, isHighCategory, type Family } from "./prompt-families.ts";

/** The file for one family, or undefined when it is missing or unreadable; the since marker is not part of the text. */
export const familyFile = (family: Family): { readonly family: Family; readonly text: string } | undefined => {
  const file = join(promptsDir(), "families", `${family}.md`);
  try {
    const text = readFileSync(file, "utf8")
      .replace(/^<!-- since: [^>]*-->\s*\n+/, "")
      .trimEnd();
    return { family, text };
  } catch {
    return undefined;
  }
};

/**
 * The family file a lane prompt gets after its footer, or undefined when it gets none: a high-tier category, a missing
 * model, an unknown family, or a missing/unreadable family file all mean no addendum.
 */
export const familyAddendum = (
  model: string | undefined,
  category: string | undefined,
): { readonly family: Family; readonly text: string } | undefined => {
  if (isHighCategory(category)) return undefined;
  const family = familyOf(model);
  return family === undefined ? undefined : familyFile(family);
};
