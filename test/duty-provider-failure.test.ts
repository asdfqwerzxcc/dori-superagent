import { describe, expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { done, ready, report, startLane } from "../src/lanes.ts";
import { laneStatusLines } from "../src/status-scan.ts";
import { omoPane } from "./fake.ts";
import { setup } from "./harness-setup.ts";

const FAILURE_LINE = "Error: 403: The free Muse Ember 1.1 window has ended";
const failureScreen = (): string => omoPane([` ${FAILURE_LINE}`, " failed · provider_error"], undefined);
const normalScreen = (): string => omoPane([" working on the task"], undefined);
const failed = (received: readonly string[]): string[] => received.filter((m) => m.includes("[FAILED "));

describe("a waiting lane whose pane shows a provider failure", () => {
  test("(a) an idle-demoted waiting lane: the lead report carries the failure line, the note lands, no nudge is typed", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "ember-403", brief, { group: "w1" });
    const pane = w.panes.get(lane.paneId)!;
    pane.status = "working";
    pane.screen = failureScreen();
    w.clock = lane.createdAt;
    expect(await dutyTick(d)).toEqual([]);

    pane.status = "idle";
    w.clock = lane.createdAt + 5 * 60_000;
    expect(await dutyTick(d)).toContainEqual({ lane: "ember-403", action: "demoted", detail: expect.any(String) });
    expect(d.store.lane("ember-403")!.status).toBe("waiting");

    w.clock = lane.createdAt + 6 * 60_000;
    expect(await dutyTick(d)).toContainEqual({
      lane: "ember-403",
      action: "failed",
      detail: `provider_error: ${FAILURE_LINE}`,
    });
    expect(failed(lead.received)).toHaveLength(1);
    expect(failed(lead.received)[0]).toContain("[FAILED ember-403]");
    expect(failed(lead.received)[0]).toContain(`provider_error: ${FAILURE_LINE}`);
    expect(pane.received).toEqual([]);

    const record = d.store.lane("ember-403")!;
    expect(record.status).toBe("waiting");
    expect(record.failure?.text).toBe(`provider_error: ${FAILURE_LINE}`);
    expect(record.log.at(-1)).toMatchObject({ kind: "note", text: `provider_error: ${FAILURE_LINE}` });
    expect(record.log.some((e) => e.kind === "nudge")).toBe(false);
    const row = (await laneStatusLines(d, d.store.lanes())).find((line) => line.startsWith("ember-403"));
    expect(row).toContain("provider_error: Error: 403");

    w.clock += 60_000;
    expect((await dutyTick(d)).filter((e) => e.lane === "ember-403")).toEqual([]);
    expect(failed(lead.received)).toHaveLength(1);

    await report(d, "ember-403", "back on another model");
    expect(d.store.lane("ember-403")!.failure).toBeUndefined();
    expect(d.store.lane("ember-403")!.status).toBe("working");
  });

  test("(a) a lane that reported WAITING itself is still classified failed when its pane shows the error", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "explicit-wait", brief, { group: "w1" });
    const pane = w.panes.get(lane.paneId)!;
    pane.status = "idle";
    pane.screen = failureScreen();
    await report(d, "explicit-wait", "WAITING: a person must pick a model", "waiting");
    w.clock = lane.createdAt + 11 * 60_000;
    expect(await dutyTick(d)).toContainEqual({
      lane: "explicit-wait",
      action: "failed",
      detail: `provider_error: ${FAILURE_LINE}`,
    });
    expect(failed(lead.received).at(-1)).toContain(`provider_error: ${FAILURE_LINE}`);
    expect(d.store.lane("explicit-wait")!.log.at(-1)).toMatchObject({
      kind: "note",
      text: `provider_error: ${FAILURE_LINE}`,
    });
    expect(pane.received).toEqual([]);
  });
});

describe("a waiting lane with no failure signal", () => {
  test("(b) behaves as before: nudges at 10 and 20 minutes, escalates at 40, with no failure line", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "quiet-wait", brief, { group: "w1" });
    const pane = w.panes.get(lane.paneId)!;
    pane.status = "idle";
    pane.screen = normalScreen();
    const at = async (min: number) => {
      w.clock = lane.createdAt + min * 60_000;
      return dutyTick(d);
    };
    expect(await at(0)).toEqual([]);
    expect(await at(5)).toContainEqual({ lane: "quiet-wait", action: "demoted", detail: expect.any(String) });
    expect(await at(15)).toContainEqual({ lane: "quiet-wait", action: "nudge-1" });
    expect(await at(25)).toContainEqual({ lane: "quiet-wait", action: "nudge-2" });
    expect(await at(45)).toContainEqual({ lane: "quiet-wait", action: "escalated" });
    expect(lead.received.at(-1)).toContain("[ESCALATE quiet-wait]");
    expect(lead.received.some((m) => m.includes("provider_error") || m.includes("[FAILED "))).toBe(false);
    const record = d.store.lane("quiet-wait")!;
    expect(record.failure).toBeUndefined();
    expect(record.log.some((e) => e.kind === "note")).toBe(false);
  });
});

describe("lanes that are already closed or finished", () => {
  test("(c) ready, done, dropped and lost lanes are left untouched even when their pane shows the failure", async () => {
    const { w, d, lead, brief } = setup();
    const keys = ["ready-lane", "done-lane", "dropped-lane", "lost-lane"] as const;
    const lanes = await Promise.all(keys.map((key) => startLane(d, key, brief, { group: "w1" })));
    await ready(d, "ready-lane", "final answer", ["https://example.test/pull/9"]);
    await ready(d, "done-lane", "final answer", ["https://example.test/pull/10"]);
    await done(d, "done-lane");
    await ready(d, "dropped-lane", "final answer", ["https://example.test/pull/11"]);
    await done(d, "dropped-lane", { drop: "superseded" });
    d.store.saveLane({ ...d.store.lane("lost-lane")!, status: "lost" });
    for (const lane of lanes) {
      const pane = w.panes.get(lane.paneId);
      if (pane === undefined) continue;
      pane.status = "idle";
      pane.screen = failureScreen();
    }
    const before = new Map(keys.map((key) => [key, d.store.lane(key)!]));
    lead.received.length = 0;
    w.clock = lanes[0]!.createdAt + 2 * 60 * 60_000;
    const events = await dutyTick(d);
    expect(events.filter((e) => e.lane !== undefined && (keys as readonly string[]).includes(e.lane))).toEqual([]);
    expect(failed(lead.received)).toEqual([]);
    for (const key of keys) expect(d.store.lane(key)).toEqual(before.get(key));
  });
});
