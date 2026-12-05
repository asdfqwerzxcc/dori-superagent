import { ensureUpCheck, startEnsureUpBeat, stopEnsureUpBeat } from "../supervisors/ensure-up.ts";
import { ensureUpOff } from "../supervisors.ts";
import type { EnsureUpState } from "../supervisors/ensure-up.ts";
import type { Plugin } from "./plugin.ts";

const beats = new Map<string, () => void>();
const last = new Map<string, EnsureUpState | "">();

export const ensureUpPlugin: Plugin = {
  name: "ensure-up",
  intervalMs: 20_000,
  async run(ctx) {
    // The host holds `state/plugins/ensure-up.lock.d/` before the first tick, so that directory is the only gate.
    // The legacy `state/ensure-up.lock` is a mirror this beat writes for older releases, never an admission check.
    if (!beats.has(ctx.home)) beats.set(ctx.home, startEnsureUpBeat(ctx.home, ctx.startedAt));
    await ensureUpCheck({
      home: ctx.home,
      log: ctx.log,
      startedAt: ctx.startedAt,
      report: (state, line) => {
        if (last.get(ctx.home) === state) return;
        last.set(ctx.home, state);
        ctx.log(line);
      },
    });
  },
  stop(ctx) {
    stopEnsureUpBeat(ctx.home);
    last.delete(ctx.home);
  },
  status: (c) => (ensureUpOff(c.home) ? "off" : ""),
};
