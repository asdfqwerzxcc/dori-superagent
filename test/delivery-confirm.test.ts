import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { dutyTick } from "../src/duty.ts";
import { confirmationNeedles } from "../src/inbox-confirm.ts";
import { flushInbox, send } from "../src/inbox.ts";
import { composerDraft, outsideComposer } from "../src/runtime/screen.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import type { SessionRuntime } from "../src/runtime/types.ts";
import { href, omoPane, World } from "./fake.ts";
import { terminal } from "./fake-hc.ts";
import { setup } from "./harness-setup.ts";

// A delivery the runtime accepted (exit 0) but the TUI never kept must not report DELIVERED: the inbox entry stays
// queued and the next flush retries it (the swallowed-inbound failure of 2026-12-06). Text sitting in omo's composer is
// never evidence: that is exactly what a swallowed Enter leaves behind.

const NOT_READY = '{"error":{"code":"agent_not_ready"}}';
const LEAD = href("w1:p1");

function lined(w: World, id = "w1:p1") {
  const pane = w.panes.get(id) ?? w.addPane(id, "idle");
  pane.transcript = [];
  return pane;
}

async function sendOut(d: ReturnType<World["deps"]>, text: string): Promise<string> {
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    await main(["send", "lead", "--text", text], d);
  } finally {
    console.log = log;
  }
  return out.join("\n");
}

describe("a dropped inject is never settled as delivered", () => {
  test("herdr agent prompt: QUEUED while swallowed, flushed by duty once the pane takes it", async () => {
    const { w, d, lead } = setup();
    lined(w);
    lead.swallow = true;
    expect(await send(d, "lead", "INBOUND needle one", "cli")).toBe("QUEUED");
    expect(lead.received).toEqual([]);
    expect(d.store.queued(LEAD).map((m) => m.text)).toEqual(["INBOUND needle one"]);

    lead.swallow = false;
    expect(await dutyTick(d)).toContainEqual({ pane: "w1:p1", action: "flushed" });
    expect(lead.received).toEqual(["INBOUND needle one"]);
    expect(d.store.queued(LEAD)).toEqual([]);
  });

  test("herdr typed fallback: an unconfirmed Enter stays typed and is retried as Enter only", async () => {
    const { w, d, lead } = setup();
    lined(w);
    w.promptFails.set("w1:p1", NOT_READY);
    lead.swallow = true;
    expect(await send(d, "lead", "typed needle two", "cli")).toBe("QUEUED");
    const held = d.store.queued(LEAD);
    expect(held).toHaveLength(1);
    expect(held[0]!.attempt?.state).toBe("typed");
    const sends = () => w.calls.filter((c) => c.argv[1] === "send-text").length;
    expect(sends()).toBe(1);

    lead.swallow = false;
    expect(await dutyTick(d)).toContainEqual({ pane: "w1:p1", action: "flushed" });
    expect(sends()).toBe(1);
    expect(lead.received).toEqual(["typed needle two"]);
    expect(d.store.queued(LEAD)).toEqual([]);
  });

  test("hc send: QUEUED while swallowed even when started is false, then flushed once it lands", async () => {
    const w = new World();
    const d = w.deps({ runtime: "hc" });
    w.hc.terminals.set("t7", terminal({ transcript: [] }));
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
    const { w, d, lead } = setup();
    lined(w);
    lead.swallow = true;
    expect(await sendOut(d, "INBOUND needle four")).toBe("QUEUED lead");
  });
});

describe("the evidence a delivery is confirmed against", () => {
  test("a landed message is DELIVERED once it shows as a turn above the composer", async () => {
    const { w, d, lead } = setup();
    lined(w);
    expect(await send(d, "lead", "INBOUND needle five", "cli")).toBe("DELIVERED");
    expect(lead.transcript?.join("\n")).toContain("INBOUND needle five");
    expect(d.store.queued(LEAD)).toEqual([]);
    // The same body again: the second turn raises the count, so an older echo cannot stand in for it.
    expect(await send(d, "lead", "INBOUND needle five", "cli")).toBe("DELIVERED");
  });

  test("an unreadable pane confirms nothing: the message stays queued for the next tick", async () => {
    const { w, d } = setup();
    lined(w);
    w.readFails = true;
    expect(await send(d, "lead", "INBOUND needle six", "cli")).toBe("QUEUED");
    expect(d.store.queued(LEAD).map((m) => m.text)).toEqual(["INBOUND needle six"]);
    expect(d.store.queued(LEAD)[0]!.attempt).toBeUndefined();
  });

  test("a body too short to prove itself is never confirmed, even though the pane shows it", async () => {
    const { w, d, lead } = setup();
    lined(w);
    expect(await send(d, "lead", "ok", "cli")).toBe("QUEUED");
    expect(lead.transcript?.join("\n")).toContain("ok");
    expect(d.store.queued(LEAD).filter((m) => m.from === "cli")[0]!.attempt?.state).toBe("ambiguous");
    // A held body is not typed again on the next tick.
    await dutyTick(d);
    const kept = d.store.queued(LEAD).filter((m) => m.from === "cli");
    expect(kept).toHaveLength(1);
    expect(kept[0]!.attempt?.state).toBe("ambiguous");
  });

  test("a body of one repeated line is not a needle either", async () => {
    const { w, d } = setup();
    lined(w);
    expect(await send(d, "lead", "ok\nok", "cli")).toBe("QUEUED");
    expect(d.store.queued(LEAD).filter((m) => m.from === "cli")).toHaveLength(1);
    expect(confirmationNeedles("ok\nok")).toEqual([]);
    expect(confirmationNeedles("Hello   World\nhello world")).toEqual([]);
    expect(confirmationNeedles("short")).toEqual(["short"]);
  });

  test("the composer is never evidence: a draft holding the body does not confirm it", () => {
    const screen = omoPane([" an earlier turn"], "INBOUND needle seven");
    expect(outsideComposer(screen)).toBeDefined();
    expect(outsideComposer(screen)?.join("\n")).not.toContain("INBOUND needle seven");
    expect(composerDraft(screen)).toContain("INBOUND needle seven");
  });

  test("a copy that arrives after the attempt settles it, without typing the body twice", async () => {
    const { w, d, lead } = setup();
    lead.screen = omoPane([], undefined);
    lead.swallow = true;
    expect(await send(d, "lead", "INBOUND needle twelve", "cli")).toBe("QUEUED");
    expect(d.store.queued(LEAD)[0]!.attempt?.state).toBe("retry");
    lead.screen = omoPane([" INBOUND needle twelve"], undefined);
    expect(await flushInbox(d, LEAD)).toBe("delivered");
    expect(d.store.queued(LEAD)).toEqual([]);
    expect(w.calls.filter((c) => c.argv[0] === "agent")).toHaveLength(1);
    expect(lead.screen.split("INBOUND needle twelve")).toHaveLength(2);
  });

  test("typed text gone from the input without a turn is held, not resent and not believed", async () => {
    const { w, d, lead } = setup();
    lined(w);
    lead.swallow = true;
    d.store.enqueue(LEAD, {
      at: w.clock - 1,
      from: "cli",
      text: "typed needle eight",
      attempt: { at: w.clock - 1, state: "typed", detail: "key press failed" },
    });
    expect(await flushInbox(d, LEAD)).toBe("held");
    expect(d.store.queued(LEAD).find((m) => m.text === "typed needle eight")?.attempt?.state).toBe("ambiguous");
  });
});

function transcribing(turns: string[], append: boolean): SessionRuntime {
  const never = async (): Promise<string> => {
    throw new Error("a runtime with a transcript must not be confirmed from a screen");
  };
  return {
    kind: "herdr",
    self: () => undefined,
    createGroup: async (label) => label,
    create: async () => {
      throw new Error("create is not used");
    },
    start: async () => {},
    list: async () => [],
    probe: async () => ({ status: "idle", shellInFront: false }),
    read: never,
    transcript: async () => turns,
    deliver: async (_ref, body) => {
      if (append) turns.push(body);
      return { kind: "delivered" };
    },
    submitTyped: async () => "submitted",
    typeIntoShell: async () => false,
    keys: async () => {},
    close: async () => {},
  };
}

function withTranscript(turns: string[], append: boolean) {
  const w = new World();
  const d = { ...w.deps(), runtimes: new Runtimes("herdr", () => transcribing(turns, append)) };
  const ref = href("w1:p9");
  d.store.enqueue(ref, { at: w.clock, from: "cli", text: "INBOUND needle nine" });
  return { d, ref };
}

describe("a runtime that names its own transcript", () => {
  test("the body recorded as a turn confirms it, with no screen read at all", async () => {
    const { d, ref } = withTranscript([], true);
    expect(await flushInbox(d, ref)).toBe("delivered");
    expect(d.store.queued(ref)).toEqual([]);
  });

  test("the body never recorded as a turn stays queued", async () => {
    const { d, ref } = withTranscript([], false);
    expect(await flushInbox(d, ref)).toBe("queued");
    expect(d.store.queued(ref)).toHaveLength(1);
  });
});
