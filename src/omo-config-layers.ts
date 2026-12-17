const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: string | undefined): string | undefined => (value === "" ? undefined : value);

export function activeProfile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = nonEmpty(env["OMO_PROFILE"]) ?? nonEmpty(env["OCX_PROFILE"]);
  if (direct !== undefined) return direct;
  const match = env["OPENCODE_CONFIG_DIR"]?.match(/(?:^|[\\/])profiles[\\/]([^\\/]+)[\\/]*$/);
  return nonEmpty(match?.[1]);
}

const sectionOf = (doc: Record<string, unknown>): Record<string, unknown> | undefined => {
  const native = doc["[native]"];
  if (isObject(native)) return native;
  const senpi = doc["[senpi]"];
  return isObject(senpi) ? senpi : undefined;
};

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const cleanObject = (value: unknown): unknown => {
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(key)) continue;
    Object.defineProperty(out, key, { value: cleanObject(item), enumerable: true, configurable: true, writable: true });
  }
  return out;
};

/** Deep-merges two formatOnMutation values the way omo's nc does, skipping __proto__/constructor/prototype keys. */
export function mergeFormatOnMutation(current: unknown, next: unknown): unknown {
  if (next === undefined) return current;
  if (!isObject(current) || !isObject(next)) return cleanObject(next);
  const out = cleanObject(current) as Record<string, unknown>;
  for (const [key, value] of Object.entries(next)) {
    if (UNSAFE_KEYS.has(key)) continue;
    Object.defineProperty(out, key, {
      value: mergeFormatOnMutation(out[key], value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

const layerOf = (object: unknown): unknown | undefined =>
  isObject(object) && Object.hasOwn(object, "formatOnMutation") ? object["formatOnMutation"] : undefined;

export type FormatOnMutationLayers = {
  readonly root: unknown;
  readonly section: unknown;
  readonly profileRoot: unknown;
  readonly profileSection: unknown;
};

/** The four formatOnMutation layers one document contributes, in omo's layer order. */
export function documentFormatLayers(
  doc: Record<string, unknown>,
  profile: string | undefined,
): FormatOnMutationLayers {
  const section = sectionOf(doc);
  const profiles = doc["profiles"];
  const profileEntry = profile !== undefined && isObject(profiles) ? profiles[profile] : undefined;
  const profileSection = isObject(profileEntry) ? sectionOf(profileEntry) : undefined;
  return {
    root: layerOf(doc),
    section: layerOf(section),
    profileRoot: layerOf(profileEntry),
    profileSection: layerOf(profileSection),
  };
}

/**
 * Merges every document in omo's order: all root layers first (user then outermost to innermost), then every
 * `[senpi]`/`[native]` layer, then every active-profile root layer, then every profile section layer.
 */
export function mergeFormatLayers(layers: readonly FormatOnMutationLayers[]): unknown {
  let merged: unknown;
  for (const phase of ["root", "section", "profileRoot", "profileSection"] as const) {
    for (const layer of layers) {
      const next = layer[phase];
      if (next !== undefined) merged = mergeFormatOnMutation(merged, next);
    }
  }
  return merged;
}

export const formatOnMutationOff = (value: unknown): boolean =>
  isObject(value) && Object.hasOwn(value, "mode") && value["mode"] === "off";
