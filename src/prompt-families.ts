/** The model families with a tuned addendum. The model string decides the family; a category never does. */
export const FAMILIES = ["deepseek", "glm", "kimi", "qwen", "gpt", "claude"] as const;
export type Family = (typeof FAMILIES)[number];

/** A lane in one of these categories gets goals, not shackles: its prompt carries no family addendum. */
export const HIGH_CATEGORIES: ReadonlySet<string> = new Set(["deep-high", "ultrabrain", "architect"]);

const PATTERNS: readonly (readonly [Family, RegExp])[] = [
  ["deepseek", /deepseek/i],
  ["glm", /glm/i],
  ["kimi", /kimi/i],
  ["qwen", /qwen/i],
  ["gpt", /gpt/i],
  ["claude", /claude/i],
];

/** `opencode-go/deepseek-v4.1-flash` -> `deepseek`; a model with no known family -> undefined. */
export const familyOf = (model: string | undefined): Family | undefined => {
  const text = model?.trim().toLowerCase();
  if (!text) return undefined;
  const name = text.slice(text.lastIndexOf("/") + 1);
  return PATTERNS.find(([, pattern]) => pattern.test(name))?.[0];
};

export const isHighCategory = (category: string | undefined): boolean => {
  const text = category?.trim().toLowerCase();
  return text !== undefined && text !== "" && HIGH_CATEGORIES.has(text);
};
