import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiscordMessage } from "../src/plugins/discord.ts";
import { superviseDiscord, type SupervisionIo } from "../src/plugins/discord-supervision.ts";
import type { CatchUpIo } from "../src/plugins/gateway-catchup.ts";
import { pluginCtx } from "../src/plugins/plugin.ts";
import type { SilenceIo } from "../src/plugins/silence-check.ts";

const NOW = Date.parse("2026-11-16T12:06:00.000Z");
const human = (id: string, at: string): DiscordMessage => ({
  id,
  timestamp: at,
  content: "hello",
  author: { id: "u1", username: "ana", bot: false },
});

const homeWithState = (): string => {
  const home = mkdtempSync(join(tmpdir(), "dori-discord-isolation-"));
  mkdirSync(join(home, "state"), { recursive: true });
  return home;
};

const caughtIo = (messages: readonly DiscordMessage[], delivered: string[]): CatchUpIo => ({
  token: () => "token",
  last: () => ({ c1: "1" }),
  channels: () => ["c1"],
  fetchMessages: async () => [...messages],
  deliver: async (_ctx, channel, message) => {
    delivered.push(`${channel}:${message.id}`);
  },
});

const silenceIo = (messages: readonly DiscordMessage[], delivered: string[]): SilenceIo => ({
  token: () => "token",
  channels: () => ["c1"],
  fetchMessages: async () => messages,
  deliver: async (_home, text) => {
    delivered.push(text);
  },
});

const ctxWith = (home: string, logs: string[]) => ({
  ...pluginCtx(home, "discord-supervision"),
  now: () => NOW,
  log: (line: string) => logs.push(line),
});

describe("a hung or throwing Discord step never suppresses its sibling", () => {
  test("a catch-up that never resolves times out while the silence ladder still delivers", async () => {
    const home = homeWithState();
    const logs: string[] = [];
    const delivered: string[] = [];
    const never = new Promise<DiscordMessage[]>(() => {});
    const io: SupervisionIo = {
      catchUp: { ...caughtIo([], delivered), fetchMessages: () => never },
      silence: silenceIo([human("200", "2026-11-16T12:00:00.000Z")], delivered),
    };

    const counts = await superviseDiscord(ctxWith(home, logs), io, 25);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("[SILENT 6min] ch=c1 msg=200");
    expect(logs).toContain("PLUGIN_WARN discord-supervision catch-up timeout after 25ms");
    expect(logs).toContain("GATEWAY_CATCHUP watching 0 channel(s)");
    expect(counts.catchUp).toEqual({ channels: 0, fetched: 0, delivered: 0, skipped: 0 });
  });

  test("a silence delivery that never resolves times out while the catch-up still claims", async () => {
    const home = homeWithState();
    const logs: string[] = [];
    const caught: string[] = [];
    const io: SupervisionIo = {
      catchUp: caughtIo([human("100", "2026-11-16T12:03:00.000Z")], caught),
      silence: {
        ...silenceIo([human("200", "2026-11-16T12:00:00.000Z")], []),
        deliver: () => new Promise<void>(() => {}),
      },
    };

    await superviseDiscord(ctxWith(home, logs), io, 25);
    expect(caught).toEqual(["c1:100"]);
    expect(logs).toContain("PLUGIN_WARN discord-supervision silence timeout after 25ms");
  });

  test("a throwing silence step is one line, and the next tick still sweeps", async () => {
    const home = homeWithState();
    const logs: string[] = [];
    const delivered: string[] = [];
    const broken: SupervisionIo = {
      catchUp: caughtIo([human("101", "2026-11-16T12:03:00.000Z")], delivered),
      silence: {
        ...silenceIo([], []),
        channels: () => {
          throw new Error("boom");
        },
      },
    };

    await superviseDiscord(ctxWith(home, logs), broken, 100);
    expect(delivered).toEqual(["c1:101"]);
    expect(logs).toContain("PLUGIN_WARN discord-supervision silence boom");

    const next: SupervisionIo = {
      catchUp: caughtIo([human("102", "2026-11-16T12:04:00.000Z")], delivered),
      silence: silenceIo([], []),
    };
    await superviseDiscord(ctxWith(home, logs), next, 100);
    expect(delivered).toEqual(["c1:101", "c1:102"]);
    expect(logs.filter((line) => line.includes("timeout"))).toEqual([]);
  });

  test("a step that settles after its deadline is not started twice", async () => {
    const home = homeWithState();
    const logs: string[] = [];
    const delivered: string[] = [];
    let release: (messages: DiscordMessage[]) => void = () => {};
    const pending = new Promise<DiscordMessage[]>((resolve) => {
      release = resolve;
    });
    const first: SupervisionIo = {
      catchUp: { ...caughtIo([], delivered), fetchMessages: () => pending },
      silence: silenceIo([], []),
    };

    await superviseDiscord(ctxWith(home, logs), first, 20);
    const second: SupervisionIo = {
      catchUp: {
        ...caughtIo([], delivered),
        fetchMessages: async () => {
          throw new Error("a second catch-up started");
        },
      },
      silence: silenceIo([], []),
    };
    await superviseDiscord(ctxWith(home, logs), second, 20);
    expect(logs).toContain("PLUGIN_WARN discord-supervision catch-up previous step still running; skipped");

    release([human("100", "2026-11-16T12:03:00.000Z")]);
    await Bun.sleep(1);
    expect(delivered).toEqual(["c1:100"]);

    await superviseDiscord(ctxWith(home, logs), { catchUp: caughtIo([], delivered), silence: silenceIo([], []) }, 20);
    expect(delivered).toEqual(["c1:100"]);
  });

  test("a silence step that settles after its deadline is not started twice", async () => {
    const home = homeWithState();
    const logs: string[] = [];
    const caught: string[] = [];
    let silenceDeliveries = 0;
    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first: SupervisionIo = {
      catchUp: caughtIo([], caught),
      silence: {
        ...silenceIo([human("200", "2026-11-16T12:00:00.000Z")], []),
        deliver: async () => {
          silenceDeliveries += 1;
          await pending;
        },
      },
    };
    await superviseDiscord(ctxWith(home, logs), first, 20);

    const second: SupervisionIo = {
      catchUp: caughtIo([human("101", "2026-11-16T12:03:00.000Z")], caught),
      silence: silenceIo([human("200", "2026-11-16T12:00:00.000Z")], []),
    };
    await superviseDiscord(ctxWith(home, logs), second, 20);
    expect(logs).toContain("PLUGIN_WARN discord-supervision silence previous step still running; skipped");
    expect(caught).toEqual(["c1:101"]);

    release();
    await Bun.sleep(1);
    expect(silenceDeliveries).toBe(1);
  });

  test("a permanently hung step asks for a restart after three stalled ticks", async () => {
    const home = homeWithState();
    const logs: string[] = [];
    const never = new Promise<DiscordMessage[]>(() => {});
    const io: SupervisionIo = {
      catchUp: { ...caughtIo([], []), fetchMessages: () => never },
      silence: silenceIo([], []),
    };
    const ctx = ctxWith(home, logs);
    expect((await superviseDiscord(ctx, io, 20)).restart).toBeUndefined();
    expect((await superviseDiscord(ctx, io, 20)).restart).toBeUndefined();
    expect((await superviseDiscord(ctx, io, 20)).restart).toBe("catch-up");
  });
});
