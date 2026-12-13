// The usage recorder a fake World hands its Deps, split out of fake.ts for the 250-line rule.
import type { DutyCounts, TelemetryEvent, Usage } from "../src/telemetry.ts";

export function recorderFor(world: {
  touches: number;
  readonly usage: TelemetryEvent[];
  readonly dutyCounts: DutyCounts[];
}): Usage {
  return {
    touch: () => {
      world.touches++;
    },
    record: (e) => {
      world.usage.push(e);
    },
    duty: (c) => {
      world.dutyCounts.push(c);
    },
    flush: async () => {},
  };
}
