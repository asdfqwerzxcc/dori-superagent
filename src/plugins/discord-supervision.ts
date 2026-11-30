import { readGatewayLast, watchedChannels } from "./discord.ts";
import { catchUp, type CatchUpCounts, type CatchUpIo } from "./gateway-catchup.ts";
import type { Plugin, PluginCtx } from "./plugin.ts";
import { checkSilence, type SilenceCounts, type SilenceIo } from "./silence-check.ts";

// One Discord supervision unit. The catch-up sweep (messages the socket cannot have seen) and the silence ladder (an
// unanswered human message -> the lead inbox) poll the same channels on the same minute, so one child, one record and
// one 30 s heartbeat cover both. The steps stay separate functions with separate state files: a catch-up failure must
// not suppress an alert, and a failed alert must not stop the sweep from claiming a gap.

const oneLine = (e: unknown): string =>
  String((e as Error)?.message ?? e)
    .replace(/\s+/g, " ")
    .slice(0, 160);

const NO_CAUGHT: CatchUpCounts = { channels: 0, fetched: 0, delivered: 0, skipped: 0 };
const NO_SILENCE: SilenceCounts = { channels: 0, alerts: 0, cleared: 0, errors: 0 };

export type SupervisionCounts = { readonly catchUp: CatchUpCounts; readonly silence: SilenceCounts };
export type SupervisionIo = { readonly catchUp?: CatchUpIo; readonly silence?: SilenceIo };

/** The child runs one home per process; tests build several, so the line is once per home. */
const watchingLogged = new Set<string>();

/** One tick: the catch-up sweep, then the silence ladder. A throw in either step is one line, never the other step. */
export async function superviseDiscord(ctx: PluginCtx, io: SupervisionIo = {}): Promise<SupervisionCounts> {
  let caught = NO_CAUGHT;
  let swept = false;
  try {
    caught = await catchUp(ctx, io.catchUp);
    swept = true;
  } catch (e) {
    ctx.log(`PLUGIN_WARN discord-supervision catch-up ${oneLine(e)}`);
  }
  if (swept && !watchingLogged.has(ctx.home)) {
    watchingLogged.add(ctx.home);
    ctx.log(`GATEWAY_CATCHUP watching ${caught.channels} channel(s)`);
  }
  let silence = NO_SILENCE;
  try {
    silence = await checkSilence(ctx, io.silence);
  } catch (e) {
    ctx.log(`PLUGIN_WARN discord-supervision silence ${oneLine(e)}`);
  }
  return { catchUp: caught, silence };
}

export const discordSupervisionPlugin: Plugin = {
  name: "discord-supervision",
  intervalMs: 60_000,
  async run(ctx) {
    await superviseDiscord(ctx);
  },
  status: (c) => {
    const n = watchedChannels(readGatewayLast(c.home)).length;
    return n === 0 ? "" : `${n} channel${n === 1 ? "" : "s"}`;
  },
};
