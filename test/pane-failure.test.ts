import { describe, expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { paneFailure } from "../src/lane-failure.ts";
import { startLane } from "../src/lanes.ts";
import { World, href, omoPane } from "./fake.ts";
import { terminal } from "./fake-hc.ts";
import { setup } from "./harness-setup.ts";

describe("paneFailure", () => {
  test.each([
    [
      "the free-window line above the status footer",
      "Error: 403: The free Muse Ember 1.1 window has ended",
      "provider_error: Error: 403: The free Muse Ember 1.1 window has ended",
    ],
    ["a bare provider_error footer", "failed · provider_error", "provider_error: failed · provider_error"],
    [
      "a permission_error line",
      "Error: permission_error: the model refused the tool",
      "permission_error: Error: permission_error: the model refused the tool",
    ],
    ["an HTTP 403 status", "HTTP 403 Forbidden", "provider_error: HTTP 403 Forbidden"],
    [
      "a closing model window without a status code",
      "the free model window has ended for today",
      "provider_error: the free model window has ended for today",
    ],
  ])("%s is one classified line", (_name, line, expected) => {
    expect(paneFailure(omoPane([` ${line}`], undefined))?.text).toBe(expected);
  });

  test("a normal idle screen has no failure signal", () => {
    expect(paneFailure(omoPane([" working on the task", " all tests passed"], undefined))).toBeUndefined();
  });
});

describe("duty with an unreadable pane", () => {
  test("a waiting lane whose pane cannot be read stays on the ordinary nudge path", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "blind-wait", brief, { group: "w1" });
    const pane = w.panes.get(lane.paneId)!;
    pane.status = "idle";
    pane.screen = omoPane([" working"], undefined);
    w.clock = lane.createdAt;
    expect(await dutyTick(d)).toEqual([]);
    w.clock = lane.createdAt + 5 * 60_000;
    expect(await dutyTick(d)).toContainEqual({ lane: "blind-wait", action: "demoted", detail: expect.any(String) });
    w.readFails = true;
    w.clock = lane.createdAt + 15 * 60_000;
    expect(await dutyTick(d)).toContainEqual({ lane: "blind-wait", action: "nudge-1" });
    expect(d.store.lane("blind-wait")!.failure).toBeUndefined();
  });
});

describe("duty on an hc lane with the failure on screen", () => {
  test("a waiting hc terminal is reported as failed like the 2026-12-15 hc:t40 case", async () => {
    const w = new World();
    const d = w.deps({ runtime: "hc" });
    const lead = w.addPane("w1:p1", "idle");
    d.store.setRole("lead", href("w1:p1"));
    w.hc.terminals.set(
      "t1",
      terminal({
        status: { state: "idle", app: "omo" },
        screen: omoPane(
          [" Error: 403: The free Muse Ember 1.1 window has ended", " failed · provider_error"],
          undefined,
        ),
      }),
    );
    d.store.saveLane({
      key: "hc-lane",
      sessionRef: { runtime: "hc", id: "t1", group: "g" },
      paneId: "t1",
      tabId: "",
      brief: "/b.md",
      cwd: "/w",
      status: "waiting",
      createdAt: 0,
      lastActivityAt: 0,
      nudges: 0,
      log: [],
    });
    w.clock = 11 * 60_000;
    expect(await dutyTick(d)).toContainEqual({
      lane: "hc-lane",
      action: "failed",
      detail: "provider_error: Error: 403: The free Muse Ember 1.1 window has ended",
    });
    expect(lead.received.at(-1)).toContain("[FAILED hc-lane] hc:t1 is failed, not waiting");
    expect(lead.received.at(-1)).toContain("The free Muse Ember 1.1 window has ended");
    expect(w.hc.sent).toEqual([]);
  });
});
