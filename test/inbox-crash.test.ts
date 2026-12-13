import { describe, expect, test } from "bun:test";
import { flushInbox } from "../src/inbox.ts";
import { World, omoPane, href } from "./fake.ts";
import { setup } from "./harness-setup.ts";

// A flush that dies between the runtime taking the text and its attempt being saved leaves only the record it wrote
// ahead. The next flush must reconcile that record as the attempt it was: settle a copy that landed, and count a type
// that did not against the one retry the budget allows.

const LEAD = href("w1:p1");

/** The record a dead flush leaves: a first attempt, its baseline, and nothing else. */
const crashed = (d: ReturnType<World["deps"]>, at: number) =>
  d.store.enqueue(LEAD, {
    at,
    from: "cli",
    text: "INBOUND late copy",
    attempt: {
      at,
      state: "sending",
      tries: 1,
      baseline: { evidence: "pane", needles: ["inbound late copy"], count: 0 },
    },
  });

describe("an in-flight record a dead flush left", () => {
  test("settles when its copy is visible, without a second typing", async () => {
    const { w, d, lead } = setup();
    lead.screen = omoPane([" INBOUND late copy"], undefined);
    crashed(d, w.clock);
    expect(await flushInbox(d, LEAD)).toBe("delivered");
    expect(d.store.queued(LEAD)).toEqual([]);
    expect(w.calls.filter((c) => c.argv[0] === "agent")).toHaveLength(0);
  });

  test("holds when the record does not say which attempt it was", async () => {
    const { w, d, lead } = setup();
    lead.screen = omoPane([], undefined);
    lead.swallow = true;
    d.store.enqueue(LEAD, {
      at: w.clock,
      from: "cli",
      text: "INBOUND late copy",
      attempt: {
        at: w.clock,
        state: "sending",
        baseline: { evidence: "pane", needles: ["inbound late copy"], count: 0 },
      },
    });
    expect(await flushInbox(d, LEAD)).toBe("held");
    expect(w.calls.filter((c) => c.argv.includes("INBOUND late copy"))).toHaveLength(0);
  });

  test("a held batch whose notice never went out gets it on the next flush, exactly once", async () => {
    const w = new World();
    const d = w.deps();
    const pane = w.addPane("w1:p1", "idle");
    pane.screen = omoPane([], undefined);
    const lead = w.addPane("w1:p2", "idle");
    lead.screen = omoPane([], undefined);
    d.store.setRole("lead", href("w1:p2"));
    const text = "[DELIVERY-AMBIGUOUS w1:p1] 1 message(s) held, not resent";
    d.store.enqueue(href("w1:p1"), {
      at: w.clock,
      from: "cli",
      text: "INBOUND held body",
      attempt: { at: w.clock, state: "ambiguous", detail: "the Enter was accepted", notice: { text } },
    });
    expect(await flushInbox(d, href("w1:p1"))).toBe("held");
    expect(lead.received).toEqual([text]);
    expect(d.store.queued(href("w1:p1"))[0]!.attempt?.notice).toBeUndefined();
    await flushInbox(d, href("w1:p1"));
    expect(lead.received).toEqual([text]);
  });

  test("a notice stays owed while no lead is registered, never cleared", async () => {
    const w = new World();
    const d = w.deps();
    const pane = w.addPane("w1:p1", "idle");
    pane.screen = omoPane([], undefined);
    const text = "[DELIVERY-AMBIGUOUS w1:p1] 1 message(s) held, not resent";
    d.store.enqueue(href("w1:p1"), {
      at: w.clock,
      from: "cli",
      text: "INBOUND held body",
      attempt: { at: w.clock, state: "ambiguous", detail: "the Enter was accepted", notice: { text } },
    });
    expect(await flushInbox(d, href("w1:p1"))).toBe("held");
    expect(d.store.queued(href("w1:p1"))[0]!.attempt?.notice?.text).toBe(text);
    await flushInbox(d, href("w1:p1"));
    expect(d.store.queued(href("w1:p1"))[0]!.attempt?.notice?.text).toBe(text);
  });

  test("a crash between the notice send and its clear repeats the identical text (at-least-once)", async () => {
    const w = new World();
    const d = w.deps();
    const pane = w.addPane("w1:p1", "idle");
    pane.screen = omoPane([], undefined);
    const lead = w.addPane("w1:p2", "idle");
    lead.screen = omoPane([], undefined);
    d.store.setRole("lead", href("w1:p2"));
    const text = "[DELIVERY-AMBIGUOUS w1:p1] 1 message(s) held, not resent";
    const crashed = { at: w.clock, state: "ambiguous" as const, detail: "the Enter was accepted", notice: { text } };
    d.store.saveInbox(href("w1:p1"), [{ at: w.clock, from: "cli", text: "INBOUND held body", attempt: crashed }]);
    expect(await flushInbox(d, href("w1:p1"))).toBe("held");
    expect(lead.received).toEqual([text]);
    // The send went out but the flush died before clearing the marker: the next one repeats the same words.
    d.store.saveInbox(href("w1:p1"), [{ at: w.clock, from: "cli", text: "INBOUND held body", attempt: crashed }]);
    expect(await flushInbox(d, href("w1:p1"))).toBe("held");
    expect(lead.received).toEqual([text, text]);
  });

  test("counts against the retry budget when its copy is not visible", async () => {
    const { w, d, lead } = setup();
    lead.screen = omoPane([], undefined);
    lead.swallow = true;
    crashed(d, w.clock);
    expect(await flushInbox(d, LEAD)).toBe("held");
    expect(d.store.queued(LEAD).filter((m) => m.from === "cli")[0]!.attempt?.state).toBe("ambiguous");
    // One retype, then never this body again: a second flush at most touches the notice a held batch leaves.
    expect(w.calls.filter((c) => c.argv.includes("INBOUND late copy"))).toHaveLength(1);
    await flushInbox(d, LEAD);
    expect(w.calls.filter((c) => c.argv.includes("INBOUND late copy"))).toHaveLength(1);
  });
});
