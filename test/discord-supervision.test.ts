import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { status } from "../src/cli-up.ts";
import { gatewayLastPath, type DiscordMessage } from "../src/plugins/discord.ts";
import { superviseDiscord, type SupervisionIo } from "../src/plugins/discord-supervision.ts";
import { catchUp, type CatchUpIo } from "../src/plugins/gateway-catchup.ts";
import { pluginCtx } from "../src/plugins/plugin.ts";
import { PLUGINS, pluginByName } from "../src/plugins/registry.ts";
import { runPluginChild } from "../src/plugins/run.ts";
import { readSilenceState } from "../src/plugins/silence-check.ts";
import {
  enabledPluginNames,
  isPluginEnabled,
  pluginLines,
  pluginListLines,
  readPluginTick,
  readPluginsConfig,
  setPluginEnabled,
  writePluginRecord,
  writePluginTick,
  writePluginsConfig,
} from "../src/plugins/state.ts";
import { World } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

const homeWithState = (): string => {
  const home = mkdtempSync(join(tmpdir(), "dori-discord-supervision-"));
  mkdirSync(join(home, "state"), { recursive: true });
  return home;
};

const human = (id: string, at: string, content = "hello"): DiscordMessage => ({
  id,
  timestamp: at,
  content,
  author: { id: "u1", username: "ana", bot: false },
});

describe("the merged Discord supervision unit", () => {
  test("one 60 s unit replaces both old names", () => {
    expect(PLUGINS.map((p) => p.name)).toEqual(["ensure-up", "update-check", "discord-supervision"]);
    expect(pluginByName("discord-supervision")?.intervalMs).toBe(60_000);
    expect(pluginByName("gateway-catchup")).toBeUndefined();
    expect(pluginByName("silence-check")).toBeUndefined();
  });

  test("one child writes one heartbeat, and the old child names write none", async () => {
    const home = homeWithState();
    const previous = process.env["DORI_DISCORD_TOKEN"];
    delete process.env["DORI_DISCORD_TOKEN"];
    try {
      expect(await runPluginChild("discord-supervision", { home, ticks: 1 })).toBe(0);
    } finally {
      if (previous === undefined) delete process.env["DORI_DISCORD_TOKEN"];
      else process.env["DORI_DISCORD_TOKEN"] = previous;
    }
    expect(readPluginTick(home, "discord-supervision")?.pid).toBe(process.pid);
    expect(existsSync(join(home, "state", "plugins", "gateway-catchup.tick"))).toBe(false);
    expect(existsSync(join(home, "state", "plugins", "silence-check.tick"))).toBe(false);

    const now = Date.now();
    writePluginRecord(home, {
      name: "discord-supervision",
      pid: process.pid,
      startedAt: now,
      at: now,
    });
    const lines = pluginLines(home, now + 1_000, () => true).filter((line) => line.includes("discord-supervision"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`PLUGIN discord-supervision up pid=${process.pid} hb=1s`);
  });

  test("dori status drops the second Discord line and prints no old name", async () => {
    const w = new World();
    const d = w.deps();
    for (const name of ["ensure-up", "update-check", "discord-supervision"]) writePluginTick(d.store.root, name);
    const { out } = await captureIo(async () => {
      await status(d);
      return 0;
    });
    const lines = out.split("\n").filter((line) => line.startsWith("PLUGIN "));
    expect(lines).toHaveLength(3);
    expect(lines.filter((line) => line.includes("discord-supervision"))).toHaveLength(1);
    expect(lines.some((line) => line.includes("gateway-catchup") || line.includes("silence-check"))).toBe(false);
  });
});

describe("the merged tick keeps both duties", () => {
  test("an unanswered message reaches the lead inbox on the 5/15 ladder, once per rung", async () => {
    const home = homeWithState();
    let now = Date.parse("2026-11-16T12:06:00.000Z");
    const delivered: string[] = [];
    const messages = [human("100", "2026-11-16T12:00:00.000Z", "are you there?")];
    const ctx = {
      ...pluginCtx(home, "discord-supervision"),
      now: () => now,
      log: () => {},
    };
    const io: SupervisionIo = {
      catchUp: {
        token: () => undefined,
        last: () => ({}),
        channels: () => [],
        fetchMessages: async () => [],
        deliver: async () => {},
      },
      silence: {
        token: () => "token",
        channels: () => ["c1"],
        fetchMessages: async () => messages,
        deliver: async (_home, text) => {
          delivered.push(text);
        },
      },
    };

    expect((await superviseDiscord(ctx, io)).silence).toMatchObject({
      alerts: 1,
      cleared: 0,
      errors: 0,
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("[SILENT 6min] ch=c1 msg=100 at=");
    expect(readSilenceState(home)).toEqual({
      c1: { messageId: "100", rung: 1 },
    });

    now = Date.parse("2026-11-16T12:16:00.000Z");
    expect((await superviseDiscord(ctx, io)).silence).toMatchObject({
      alerts: 1,
    });
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("[SILENT 16min] ch=c1 msg=100");

    now = Date.parse("2026-11-16T12:20:00.000Z");
    expect((await superviseDiscord(ctx, io)).silence).toMatchObject({
      alerts: 0,
    });
    expect(delivered).toHaveLength(2);
  });

  test("the socket-gap sweep claims only messages the socket cannot have seen", async () => {
    const home = homeWithState();
    const now = Date.parse("2026-11-16T12:05:00.000Z");
    mkdirSync(join(home, "state", "inbound"), { recursive: true });
    writeFileSync(join(home, "state", "inbound", "103.json"), "{}");
    writeFileSync(gatewayLastPath(home), JSON.stringify({ c1: "100" }));
    const batch: DiscordMessage[] = [
      human("104", "2026-11-16T12:04:58.000Z", "2 s old: the socket owns this"),
      human("102", "2026-11-16T12:03:00.000Z", "2 min old, no inbound file"),
      {
        id: "101",
        timestamp: "2026-11-16T12:02:00.000Z",
        author: { bot: true },
      },
      human("103", "2026-11-16T12:04:00.000Z", "already in inbound"),
    ];
    const delivered: string[] = [];
    const io: CatchUpIo = {
      token: () => "token",
      last: () => ({ c1: "100" }),
      channels: () => ["c1"],
      fetchMessages: async (channel, since) => {
        expect([channel, since]).toEqual(["c1", "100"]);
        return batch;
      },
      deliver: async (_ctx, channel, message) => {
        delivered.push(`${channel}:${message.id}`);
      },
    };

    const counts = await catchUp({ ...pluginCtx(home, "discord-supervision"), now: () => now }, io);
    expect(counts).toEqual({
      channels: 1,
      fetched: 4,
      delivered: 1,
      skipped: 3,
    });
    expect(delivered).toEqual(["c1:102"]);
    // The fresh message is left for the socket, so the file stops at the last message this sweep owned.
    expect(JSON.parse(readFileSync(gatewayLastPath(home), "utf8"))).toEqual({
      c1: "103",
    });
  });

  test("a throwing catch-up step is one line and the ladder still delivers", async () => {
    const home = homeWithState();
    const now = Date.parse("2026-11-16T12:06:00.000Z");
    const delivered: string[] = [];
    const logs: string[] = [];
    const ctx = {
      ...pluginCtx(home, "discord-supervision"),
      now: () => now,
      log: (line: string) => logs.push(line),
    };
    const io: SupervisionIo = {
      catchUp: {
        token: () => "token",
        last: () => ({ c1: "100" }),
        channels: () => ["c1"],
        fetchMessages: async () => {
          throw new Error("discord down");
        },
        deliver: async () => {},
      },
      silence: {
        token: () => "token",
        channels: () => ["c1"],
        fetchMessages: async () => [human("100", "2026-11-16T12:00:00.000Z")],
        deliver: async (_home, text) => {
          delivered.push(text);
        },
      },
    };

    await superviseDiscord(ctx, io);
    expect(delivered).toHaveLength(1);
    expect(logs).toContain("PLUGIN_WARN discord-supervision catch-up discord down");
  });
});

describe("disabling the merged unit", () => {
  test("a home that disabled either old Discord half stays off until the merged name is enabled", () => {
    const home = homeWithState();
    writePluginsConfig(home, setPluginEnabled(home, "silence-check", false));
    expect(isPluginEnabled(home, "discord-supervision")).toBe(false);
    expect(enabledPluginNames(home)).not.toContain("discord-supervision");

    writePluginsConfig(home, setPluginEnabled(home, "discord-supervision", true));
    expect(readPluginsConfig(home)).toEqual({ disabled: [] });
    expect(isPluginEnabled(home, "discord-supervision")).toBe(true);

    writePluginsConfig(home, setPluginEnabled(home, "gateway-catchup", false));
    expect(isPluginEnabled(home, "discord-supervision")).toBe(false);
  });

  test("plugin list names the old entry that keeps the merged unit off", () => {
    const home = homeWithState();
    writePluginsConfig(home, setPluginEnabled(home, "silence-check", false));
    expect(pluginListLines(home, Date.now(), () => true)).toContain(
      "PLUGIN discord-supervision disabled (legacy silence-check disabled)",
    );
  });
});
