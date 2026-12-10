import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { dutyTick } from "../src/duty.ts";
import { send } from "../src/inbox.ts";
import { terminal } from "./fake-hc.ts";
import { setup } from "./harness-setup.ts";
import { href } from "./fake.ts";

// A delivery the runtime accepted (exit 0) but the TUI never kept must not report DELIVERED: the inbox entry
// stays queued and the next flush retries it (the swallowed-inbound failure of 2026-12-06).

const NOT_READY = '{"error":{"code":"agent_not_ready"}}';

describe("an inject that never lands", () => {
  test("herdr agent prompt: QUEUED while swallowed, flushed by duty once the pane takes it", async () => {
    const { d, lead } = setup();
    lead.swallow = true;
    expect(await send(d, "lead", "INBOUND needle one", "cli")).toBe("QUEUED");
    expect(lead.received).toEqual([]);
    expect(d.store.queued(href("w1:p1")).map((m) => m.text)).toEqual(["INBOUND needle one"]);

    lead.swallow = false;
    expect(await dutyTick(d)).toContainEqual({ pane: "w1:p1", action: "flushed" });
    expect(lead.received).toEqual(["INBOUND needle one"]);
    expect(d.store.queued(href("w1:p1"))).toEqual([]);
  });

  test("herdr typed fallback: an unconfirmed Enter stays typed and is retried as Enter only", async () => {
    const { w, d, lead } = setup();
    w.promptFails.set("w1:p1", NOT_READY);
    lead.swallow = true;
    expect(await send(d, "lead", "typed needle two", "cli")).toBe("QUEUED");
    const held = d.store.queued(href("w1:p1"));
    expect(held).toHaveLength(1);
    expect(held[0]!.attempt?.state).toBe("typed");
    const sends = () => w.calls.filter((c) => c.argv[0] === "pane" && c.argv[1] === "send-text").length;
    expect(sends()).toBe(1);

    lead.swallow = false;
    expect(await dutyTick(d)).toContainEqual({ pane: "w1:p1", action: "flushed" });
    expect(sends()).toBe(1);
    expect(lead.received).toEqual(["typed needle two"]);
    expect(d.store.queued(href("w1:p1"))).toEqual([]);
  });

  test("hc send: QUEUED while swallowed even when started is false, then flushed once it lands", async () => {
    const { w } = setup({ runtime: "hc" });
    const d = w.deps({ runtime: "hc" });
    w.hc.terminals.set("t7", terminal());
    w.hc.knobs.swallow = true;
    w.hc.knobs.started = false;
    expect(await send(d, "hc:t7", "INBOUND needle three", "cli")).toBe("QUEUED");
    expect(w.hc.sent).toEqual([]);
    expect(d.store.queued({ runtime: "hc", id: "t7" })).toHaveLength(1);

    w.hc.knobs.swallow = false;
    expect(await dutyTick(d)).toContainEqual({ pane: "hc:t7", action: "flushed" });
    expect(w.hc.sent.map((m) => m.text)).toEqual(["INBOUND needle three"]);
    expect(d.store.queued({ runtime: "hc", id: "t7" })).toEqual([]);
  });

  test("dori send prints QUEUED, not DELIVERED, for a swallowed inject", async () => {
    const { d, lead } = setup();
    lead.swallow = true;
    const out: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    let code: number;
    try {
      code = await main(["send", "lead", "--text", "INBOUND needle four"], d);
    } finally {
      console.log = log;
    }
    expect(code).toBe(0);
    expect(out.join("\n")).toBe("QUEUED lead");
  });
});
