import { describe, expect, test } from "bun:test";
import { flushInbox } from "../src/inbox.ts";
import { omoPane, href, type World } from "./fake.ts";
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
