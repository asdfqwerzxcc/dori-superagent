import { describe, expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { ready, startLane } from "../src/lanes.ts";
import { setup } from "./harness-setup.ts";

describe("duty passes over unwatched lanes", () => {
  test("a lost lane is re-announced once a day, not every tick, and its status never changes", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "gone-lane", brief, { group: "w1" });
    w.panes.delete(lane.paneId);
    expect(await dutyTick(d)).toContainEqual({ lane: "gone-lane", action: "lost" });
    expect(lead.received.filter((m) => m.includes("[LOST gone-lane]"))).toHaveLength(1);
    expect(d.store.lane("gone-lane")!.status).toBe("lost");

    w.clock += 23 * 60 * 60_000;
    expect(await dutyTick(d)).toEqual([]);
    expect(lead.received.filter((m) => m.includes("[LOST gone-lane]"))).toHaveLength(1);

    w.clock += 2 * 60 * 60_000;
    expect(await dutyTick(d)).toContainEqual({ lane: "gone-lane", action: "lost-reminder" });
    expect(lead.received.at(-1)).toContain("[LOST gone-lane] still lost 25h");
    expect(lead.received.at(-1)).toContain("dori done --drop gone-lane --reason");
    expect(d.store.lane("gone-lane")!.status).toBe("lost");

    expect(await dutyTick(d)).toEqual([]);
    expect(lead.received.filter((m) => m.includes("[LOST gone-lane]"))).toHaveLength(2);
  });

  test("a READY lane whose pane vanishes is reported once and stays ready", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "landed", brief, { group: "w1" });
    await ready(d, "landed", "fixed it", ["file:///x"]);
    lead.received.length = 0;
    w.panes.delete(lane.paneId);

    expect(await dutyTick(d)).toContainEqual({ lane: "landed", action: "lost-after-ready" });
    expect(lead.received).toHaveLength(1);
    expect(lead.received[0]).toContain("[LOST-AFTER-READY landed]");
    expect(d.store.lane("landed")!.status).toBe("ready");
    expect(d.store.lane("landed")!.log.at(-1)).toMatchObject({ kind: "lost-after-ready" });

    w.clock += 90 * 60_000;
    expect(await dutyTick(d)).toEqual([]);
    expect(lead.received).toHaveLength(1);
    expect(d.store.lane("landed")).toMatchObject({ status: "ready", nudges: 0 });
  });
});
