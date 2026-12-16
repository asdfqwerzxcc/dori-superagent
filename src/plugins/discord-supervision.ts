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
const NO_SILENCE: SilenceCounts = { channels: 0, alerts: 0, cleared: 0, held: 0, errors: 0 };

/** A step that outlives one heartbeat is hung: the tick reports it and runs the next one instead of waiting forever. */
export const STEP_TIMEOUT_MS = 30_000;
/** Three consecutive stalled ticks ask the supervisor to restart the child, so a permanent hang is not silent. */
const MAX_STALLS = 3;

export type SupervisionCounts = {
  readonly catchUp: CatchUpCounts;
  readonly silence: SilenceCounts;
  readonly restart?: "catch-up" | "silence";
};
export type SupervisionIo = { readonly catchUp?: CatchUpIo; readonly silence?: SilenceIo };

type Step<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly timedOut: boolean; readonly busy?: boolean; readonly error?: string };

/** Races one step against the deadline; a late rejection has a handler, so a timeout never becomes an unhandled throw. */
async function bounded<T>(work: Promise<T>, timeoutMs: number): Promise<Step<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Step<T>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, timedOut: true }), timeoutMs);
    timer.unref?.();
  });
  const settled = work.then(
    (value): Step<T> => ({ ok: true, value }),
    (e: unknown): Step<T> => ({ ok: false, timedOut: false, error: oneLine(e) }),
  );
  const outcome = await Promise.race([settled, deadline]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

/** The child runs one home per process; tests build several, so the line is once per home. */
const watchingLogged = new Set<string>();

/** A step that outlived its deadline is still running; the next tick skips it rather than start a second copy. */
const inFlight = new Map<string, Promise<unknown>>();
/** Consecutive stalled ticks per home and step; a success clears the count. */
const stalls = new Map<string, number>();

/** One tick: both duties start together, each against its own deadline, so a hung or throwing step never stops the other. */
export async function superviseDiscord(
  ctx: PluginCtx,
  io: SupervisionIo = {},
  timeoutMs: number = STEP_TIMEOUT_MS,
): Promise<SupervisionCounts> {
  const step = <T>(key: string, work: () => Promise<T>): Promise<Step<T>> => {
    if (inFlight.has(key))
      return Promise.resolve({
        ok: false,
        timedOut: false,
        busy: true,
        error: "previous step still running; skipped",
      });
    const running = work();
    inFlight.set(key, running);
    void running.then(
      () => inFlight.delete(key),
      () => inFlight.delete(key),
    );
    return bounded(running, timeoutMs);
  };
  const [caughtStep, silenceStep] = await Promise.all([
    step(`${ctx.home}\0catch-up`, () => catchUp(ctx, io.catchUp)),
    step(`${ctx.home}\0silence`, () => checkSilence(ctx, io.silence)),
  ]);
  const note = (key: string, outcome: Step<unknown>): number => {
    const next = outcome.ok ? 0 : (stalls.get(key) ?? 0) + 1;
    stalls.set(key, next);
    return next;
  };
  const caughtStalls = note(`${ctx.home}\0catch-up`, caughtStep);
  const silenceStalls = note(`${ctx.home}\0silence`, silenceStep);
  const restart = caughtStalls >= MAX_STALLS ? "catch-up" : silenceStalls >= MAX_STALLS ? "silence" : undefined;
  if (!caughtStep.ok) {
    ctx.log(
      caughtStep.timedOut
        ? `PLUGIN_WARN discord-supervision catch-up timeout after ${timeoutMs}ms`
        : `PLUGIN_WARN discord-supervision catch-up ${caughtStep.error ?? "failed"}`,
    );
  }
  if (!watchingLogged.has(ctx.home)) {
    watchingLogged.add(ctx.home);
    ctx.log(`GATEWAY_CATCHUP watching ${caughtStep.ok ? caughtStep.value.channels : 0} channel(s)`);
  }
  if (!silenceStep.ok) {
    ctx.log(
      silenceStep.timedOut
        ? `PLUGIN_WARN discord-supervision silence timeout after ${timeoutMs}ms`
        : `PLUGIN_WARN discord-supervision silence ${silenceStep.error ?? "failed"}`,
    );
  }
  return {
    catchUp: caughtStep.ok ? caughtStep.value : NO_CAUGHT,
    silence: silenceStep.ok ? silenceStep.value : NO_SILENCE,
    ...(restart === undefined ? {} : { restart }),
  };
}

export const discordSupervisionPlugin: Plugin = {
  name: "discord-supervision",
  intervalMs: 60_000,
  async run(ctx) {
    const counts = await superviseDiscord(ctx);
    if (counts.restart !== undefined) {
      ctx.log(`PLUGIN_WARN discord-supervision restarting after ${MAX_STALLS} stalled ticks (${counts.restart})`);
      process.exit(1);
    }
  },
  status: (c) => {
    const n = watchedChannels(readGatewayLast(c.home)).length;
    return n === 0 ? "" : `${n} channel${n === 1 ? "" : "s"}`;
  },
};
