import { describe, expect, test } from "bun:test";
import { startLane } from "../src/lanes.ts";
import { HOUR, summary } from "../src/loop.ts";
import { lose, setup } from "./loop-setup.ts";

describe("lost lanes in the hourly loop", () => {
  test("a lost lane is in the audit and the summary with its age and drop command", async () => {
    const { w, d, brief, tick } = setup();
    const dead = await startLane(d, "dead", brief, { group: "w1" });
    w.panes.get(dead.paneId)!.status = "idle";
    lose(d, "dead");
    w.clock += 48 * HOUR;

    const run = await tick({ maxStarts: 0 });
    expect(run.findings).toEqual([
      `dead lost 48h ago, pane ${dead.paneId} gone: dori done --drop dead --reason <text>`,
    ]);
    expect(summary(run)).toContain("| lost: dead 48h (dori done --drop dead --reason <text>)");
    expect(d.store.lane("dead")!.status).toBe("lost");
  });
});
