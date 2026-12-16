const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function activeProfile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = env["OMO_PROFILE"]?.trim() || env["OCX_PROFILE"]?.trim();
  if (direct !== undefined && direct !== "") return direct;
  const match = env["OPENCODE_CONFIG_DIR"]?.match(/(?:^|[\\/])profiles[\\/]([^\\/]+)[\\/]*$/);
  return match?.[1] === undefined || match[1] === "" ? undefined : match[1];
}

const sectionOf = (doc: Record<string, unknown>): unknown =>
  doc["[native]"] !== undefined ? doc["[native]"] : doc["[senpi]"];

/** Deep-merges two formatOnMutation values the way omo overlays config layers. */
export function mergeFormatOnMutation(current: unknown, next: unknown): unknown {
  if (next === undefined) return current;
  if (!isObject(current) || !isObject(next)) return next;
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(next)) out[key] = mergeFormatOnMutation(out[key], value);
  return out;
}

/** The formatOnMutation value one config document contributes, with its harness and active-profile layers merged. */
export function documentFormatOnMutation(doc: Record<string, unknown>, profile: string | undefined): unknown {
  let merged: unknown;
  const add = (object: unknown): void => {
    if (isObject(object) && Object.hasOwn(object, "formatOnMutation")) {
      merged = mergeFormatOnMutation(merged, object["formatOnMutation"]);
    }
  };
  add(doc);
  const section = sectionOf(doc);
  if (isObject(section)) add(section);
  const profiles = doc["profiles"];
  if (profile !== undefined && isObject(profiles)) {
    const entry = profiles[profile];
    if (isObject(entry)) {
      add(entry);
      const profileSection = sectionOf(entry);
      if (isObject(profileSection)) add(profileSection);
    }
  }
  return merged;
}

export const formatOnMutationOff = (value: unknown): boolean => isObject(value) && value["mode"] === "off";
