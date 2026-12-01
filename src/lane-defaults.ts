import { ConfigError, readConfigFile } from "./hooks.ts";

/** The lane defaults the hourly loop passes to `dori start`: `laneModel` and `laneCategory` in config.json. */
export type LaneDefaults = { readonly model?: string; readonly category?: string };

/** Reads the optional loop defaults; an absent key means the loop starts a lane with no model, exactly as before. */
export const loadLaneDefaults = (root: string): LaneDefaults => {
  const parsed = readConfigFile(root);
  if (parsed === undefined) return {};
  const model = Reflect.get(parsed, "laneModel");
  if (model !== undefined && (typeof model !== "string" || model.trim() === ""))
    throw new ConfigError("config.json: laneModel must be a non-empty string");
  const category = Reflect.get(parsed, "laneCategory");
  if (category !== undefined && (typeof category !== "string" || category.trim() === ""))
    throw new ConfigError("config.json: laneCategory must be a non-empty string");
  return {
    ...(model === undefined ? {} : { model: model.trim() }),
    ...(category === undefined ? {} : { category: category.trim() }),
  };
};
