import { discordSupervisionPlugin } from "./discord-supervision.ts";
import { ensureUpPlugin } from "./ensure-up.ts";
import { updateCheckPlugin } from "./update-check.ts";
import type { Plugin } from "./plugin.ts";

// Every plugin is imported here by hand. `bun build`, `tsc` and the test suite must see each one statically, so there
// is no directory scan and no dynamic import: a plugin that exists is a line in this list, nothing else.

export const PLUGINS: readonly Plugin[] = [ensureUpPlugin, updateCheckPlugin, discordSupervisionPlugin];

/**
 * Names a merged unit absorbed. A home that disabled either half stays off after the upgrade, because the merged unit
 * runs both duties; enabling the merged name clears them. Old `state/plugins/<name>.*` files are stopped and removed by
 * the legacy cleanup, never left to deliver beside the merged unit.
 */
const LEGACY_PLUGIN_NAMES: Readonly<Record<string, readonly string[]>> = {
  "discord-supervision": ["gateway-catchup", "silence-check"],
};

export const legacyPluginNames = (name: string): readonly string[] => LEGACY_PLUGIN_NAMES[name] ?? [];

export const pluginByName = (name: string): Plugin | undefined => PLUGINS.find((p) => p.name === name);
