import { describe, expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { paneFailure } from "../src/lane-failure.ts";
import { ready, report, startLane } from "../src/lanes.ts";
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

  test.each([
    ["a source line number", "src/foo.ts:403:5 - error TS2322: Type 'x' is not assignable"],
    ["a test count", "403 tests passed"],
    ["an HTTP assertion text", "expected 200, got 403"],
    ["an issue reference", "closed #403 in lanes.ts"],
  ])("%s is not a provider failure", (_name, line) => {
    expect(paneFailure(omoPane([` ${line}`], undefined))).toBeUndefined();
  });

  test("a bare footer decides the kind over an older 403 line", () => {
    expect(paneFailure(omoPane([" HTTP 403 Forbidden", " failed · permission_error"], undefined))).toEqual({
      kind: "permission_error",
      text: "permission_error: failed · permission_error",
    });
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
  test("a recorded failure survives a transient unreadable pane: no nudge and no duplicate notice", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "flaky-read", brief, { group: "w1" });
    const pane = w.panes.get(lane.paneId)!;
    pane.status = "working";
    pane.screen = omoPane(
      [" Error: 403: The free Muse Ember 1.1 window has ended", " failed · provider_error"],
      undefined,
    );
    w.clock = lane.createdAt;
    expect(await dutyTick(d)).toEqual([]);
    pane.status = "idle";
    w.clock = lane.createdAt + 5 * 60_000;
    expect(await dutyTick(d)).toContainEqual({ lane: "flaky-read", action: "demoted", detail: expect.any(String) });
    w.clock = lane.createdAt + 6 * 60_000;
    expect(await dutyTick(d)).toContainEqual(expect.objectContaining({ lane: "flaky-read", action: "failed" }));
    const recorded = d.store.lane("flaky-read")!.failure;
    expect(recorded?.text).toBe("provider_error: Error: 403: The free Muse Ember 1.1 window has ended");
    expect(lead.received.filter((m) => m.includes("[FAILED flaky-read]"))).toHaveLength(1);

    w.readFails = true;
    w.clock = lane.createdAt + 70 * 60_000;
    expect((await dutyTick(d)).filter((e) => e.lane === "flaky-read")).toEqual([]);
    expect(d.store.lane("flaky-read")!.failure).toEqual(recorded);
    expect(pane.received).toEqual([]);
    expect(lead.received.filter((m) => m.includes("[FAILED flaky-read]"))).toHaveLength(1);

    w.readFails = false;
    w.clock += 60_000;
    expect((await dutyTick(d)).filter((e) => e.lane === "flaky-read")).toEqual([]);
    expect(lead.received.filter((m) => m.includes("[FAILED flaky-read]"))).toHaveLength(1);
    expect(d.store.lane("flaky-read")!.failure?.text).toBe(recorded?.text);
  });

  test("a concurrent record update during the pane read is not overwritten; the next pass reports", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "racing", brief, { group: "w1" });
    const pane = w.panes.get(lane.paneId)!;
    pane.status = "idle";
    pane.screen = omoPane([" Error: 403: The free Muse Ember 1.1 window has ended"], undefined);
    await report(d, "racing", "WAITING: checking the model", "waiting");
    const rt = d.runtimes.for(lane.sessionRef);
    const originalRead = rt.read.bind(rt);
    let injected = false;
    rt.read = async (ref, lines, opts) => {
      if (!injected) {
        injected = true;
        const fresh = d.store.lane("racing")!;
        d.store.saveLane({ ...fresh, tipSha: "bbbbbbbbbbbb" });
      }
      return originalRead(ref, lines, opts);
    };
    w.clock = lane.createdAt + 11 * 60_000;
    expect((await dutyTick(d)).filter((e) => e.lane === "racing")).toEqual([]);
    expect(d.store.lane("racing")!.tipSha).toBe("bbbbbbbbbbbb");
    expect(d.store.lane("racing")!.failure).toBeUndefined();

    w.clock += 60_000;
    expect(await dutyTick(d)).toContainEqual({
      lane: "racing",
      action: "failed",
      detail: "provider_error: Error: 403: The free Muse Ember 1.1 window has ended",
    });
    const record = d.store.lane("racing")!;
    expect(record.tipSha).toBe("bbbbbbbbbbbb");
    expect(record.failure?.text).toBe("provider_error: Error: 403: The free Muse Ember 1.1 window has ended");
    expect(lead.received.filter((m) => m.includes("[FAILED racing]"))).toHaveLength(1);
  });

  test("ready clears a recorded failure from the lane record", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "ready-after-fail", brief, { group: "w1" });
    const pane = w.panes.get(lane.paneId)!;
    pane.status = "idle";
    pane.screen = omoPane([" Error: 403: The free Muse Ember 1.1 window has ended"], undefined);
    await report(d, "ready-after-fail", "WAITING: model", "waiting");
    w.clock = lane.createdAt + 11 * 60_000;
    expect(await dutyTick(d)).toContainEqual(expect.objectContaining({ lane: "ready-after-fail", action: "failed" }));
    expect(d.store.lane("ready-after-fail")!.failure).toBeDefined();

    await ready(d, "ready-after-fail", "landed", ["https://example.test/pull/13"]);
    const record = d.store.lane("ready-after-fail")!;
    expect(record.status).toBe("ready");
    expect(record.failure).toBeUndefined();
  });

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
