import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { flushInbox, send } from "../src/inbox.ts";
import { outsideComposer } from "../src/runtime/screen.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import type { SessionRuntime } from "../src/runtime/types.ts";
import { World, href } from "./fake.ts";

// Real omo screens captured with `herdr pane read --source recent`, sanitized (titles, costs, ids, paths replaced).
const screen = (name: string) => Bun.file(join(import.meta.dir, "fixtures", "screens", `${name}.txt`)).text();

async function captureStderr(run: () => Promise<unknown>): Promise<string> {
  const chunks: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
    return chunks.join("");
  } finally {
    process.stderr.write = write;
  }
}

describe("delivery to a pane herdr calls working", () => {
  function setup(screenText?: string) {
    const w = new World();
    const d = w.deps();
    const lead = w.addPane("w1:p1", "working");
    lead.screen = screenText;
    d.store.setRole("lead", href("w1:p1"));
    return { w, d, lead };
  }

  test("live monitors and an idle screen: the message is delivered", async () => {
    const { d, lead } = setup(await screen("omo-idle-live-monitors"));
    expect(await send(d, "lead", "hello", "cli")).toBe("DELIVERED");
    expect(lead.received).toEqual(["hello"]);
  });

  test("a real turn: the lead's composer takes the message as a follow-up", async () => {
    const { w, d, lead } = setup(await screen("omo-turn"));
    expect(await send(d, "lead", "hello", "cli")).toBe("DELIVERED");
    expect(lead.received).toEqual(["hello"]);
    expect(w.calls.some((c) => c.argv[0] === "agent")).toBe(true);
  });

  test("a review child running: delivered at once, no duty tick, with the review-child warning", async () => {
    const { d, lead } = setup(await screen("omo-running-child"));
    const err = await captureStderr(() => send(d, "lead", "hello", "cli"));
    expect(lead.received).toEqual(["hello"]);
    expect(err).toContain("delivering: working, injecting into the lead's input buffer");
    expect(err).toContain("warning: a gate-review child is running in the lead pane");
  });

  test("a failed screen read keeps the message queued", async () => {
    const { d, lead } = setup(undefined);
    expect(await send(d, "lead", "hello", "cli")).toBe("QUEUED");
    expect(lead.received).toEqual([]);
  });

  test("blocked is never read as idle, whatever the screen shows", async () => {
    const { w, d, lead } = setup(await screen("omo-idle-live-monitors"));
    lead.status = "blocked";
    expect(await send(d, "lead", "hello", "cli")).toBe("QUEUED");
    expect(w.calls.some((c) => c.argv[1] === "read")).toBe(false);
  });

  test("a lead waiting on a background child: the live composer takes the message", async () => {
    const { d, lead } = setup(await screen("omo-waiting-children"));
    expect(await send(d, "lead", "hello", "cli")).toBe("DELIVERED");
    expect(lead.received).toEqual(["hello"]);
  });

  test("a draft in the composer: held, never typed over", async () => {
    const { w, d, lead } = setup(await screen("omo-draft"));
    expect(await send(d, "lead", "hello", "cli")).toBe("QUEUED");
    expect(lead.received).toEqual([]);
    expect(w.calls.some((c) => c.argv[0] === "agent" || c.argv[1] === "send-text")).toBe(false);
  });

  test("a dialog with no composer: held, nothing typed into it", async () => {
    const { w, d, lead } = setup(await screen("omo-dialog"));
    expect(await send(d, "lead", "hello", "cli")).toBe("QUEUED");
    expect(lead.received).toEqual([]);
    expect(w.calls.some((c) => c.argv[0] === "agent" || c.argv[1] === "send-text")).toBe(false);
  });

  test("the deliver and hold decisions leave their reason on stderr", async () => {
    const ready = setup(await screen("omo-waiting-children"));
    const delivered = await captureStderr(() => send(ready.d, "lead", "hello", "cli"));
    expect(delivered).toContain("delivering: working, injecting into the lead's input buffer");

    const busy = setup(await screen("omo-turn"));
    const injected = await captureStderr(() => send(busy.d, "lead", "hello", "cli"));
    expect(injected).toContain("delivering: working, injecting into the lead's input buffer");

    const lane = setupLane(await screen("omo-waiting-children"));
    const waiting = await captureStderr(() => send(lane.d, "fix-x", "hello", "cli"));
    expect(waiting).toContain("delivering: working, input box live while waiting on background children");

    const blockedLane = setupLane(await screen("omo-turn"));
    const held = await captureStderr(() => send(blockedLane.d, "fix-x", "hello", "cli"));
    expect(held).toContain("queued: working, a turn is running (esc to interrupt)");
  });
});

function setupLane(screenText?: string) {
  const w = new World();
  const d = w.deps();
  const pane = w.addPane("w1:p2", "working");
  pane.screen = screenText;
  d.store.saveLane({
    key: "fix-x",
    sessionRef: href("w1:p2"),
    paneId: "w1:p2",
    tabId: "w1:t2",
    brief: "/dev/null",
    cwd: "/",
    status: "working",
    createdAt: 0,
    lastActivityAt: 0,
    nudges: 0,
    log: [],
  });
  return { w, d, pane };
}

describe("delivery to a lane pane", () => {
  test("waiting on a live monitor with the current footer: delivered", async () => {
    const { w, d, pane } = setupLane(await screen("omo-idle-current-footer"));
    expect(await send(d, "fix-x", "hello", "cli")).toBe("DELIVERED");
    expect(pane.received).toEqual(["hello"]);
    expect(w.calls.some((c) => c.argv[0] === "agent")).toBe(true);
  });

  test("the TPS footer fused onto the composer border: delivered", async () => {
    const { d, pane } = setupLane(await screen("omo-idle-fused-tps"));
    expect(await send(d, "fix-x", "hello", "cli")).toBe("DELIVERED");
    expect(pane.received).toEqual(["hello"]);
  });

  test("waiting on a background child: delivered into the follow-up queue", async () => {
    const { d, pane } = setupLane(await screen("omo-waiting-children"));
    expect(await send(d, "fix-x", "hello", "cli")).toBe("DELIVERED");
    expect(pane.received).toEqual(["hello"]);
  });

  test("in a real turn: held, nothing typed", async () => {
    const { w, d, pane } = setupLane(await screen("omo-turn"));
    expect(await send(d, "fix-x", "hello", "cli")).toBe("QUEUED");
    expect(pane.received).toEqual([]);
    expect(w.calls.some((c) => c.argv[0] === "agent" || c.argv[1] === "send-text")).toBe(false);
  });

  test("an ambiguous entry stays held, even when the screen is ready", async () => {
    const { d, pane } = setupLane(await screen("omo-waiting-children"));
    d.store.saveInbox(href("w1:p2"), [
      { at: 1, from: "cli", text: "maybe arrived", attempt: { at: 1, state: "ambiguous" } },
    ]);
    expect(await flushInbox(d, href("w1:p2"))).toBe("held");
    expect(pane.received).toEqual([]);
  });
});

const BORDER = "─".repeat(60);

/**
 * A pane's composer box with `draft` rows above its input row, the rows `composerDraft` reads as the draft. `top` omits
 * the box's border, as a pane scrolled past it shows. The pane's transcript stays above the box.
 */
const boxed = (draft: readonly string[], top = true): string =>
  [" an earlier turn", ...(top ? [BORDER] : []), ...draft, "❯", BORDER, "~/w • CH99%"].join("\n");

/** A runtime with no transcript that shows `before`, then `after` once an inject was typed into its composer. */
function drafting(before: string, after: string) {
  let screen = before;
  let types = 0;
  const rt: SessionRuntime = {
    kind: "herdr",
    self: () => undefined,
    createGroup: async (label) => label,
    create: async () => Promise.reject(new Error("create is not used")),
    start: async () => {},
    list: async () => [],
    probe: async () => ({ status: "idle", shellInFront: false }),
    read: async () => screen,
    deliver: async () => {
      types += 1;
      screen = after;
      return { kind: "delivered" };
    },
    submitTyped: async () => "submitted",
    typeIntoShell: async () => false,
    keys: async () => {},
    close: async () => {},
  };
  const w = new World();
  const d = { ...w.deps(), runtimes: new Runtimes("herdr", () => rt) };
  const ref = href("w1:p9");
  d.store.enqueue(ref, { at: w.clock, from: "cli", text: "INBOUND needle ten" });
  return { d, ref, types: () => types };
}

describe("a composer the pane cannot show is never evidence", () => {
  test("a draft longer than the old 40-row reach does not confirm the body", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ` draft row ${i}`);
    const { d, ref } = drafting(boxed(rows), boxed([...rows, " INBOUND needle ten"]));
    expect(await flushInbox(d, ref)).toBe("queued");
    expect(d.store.queued(ref).map((m) => m.text)).toEqual(["INBOUND needle ten"]);
  });

  test("an input row whose box top is not on screen confirms nothing", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ` draft row ${i}`);
    const after = boxed([...rows, " INBOUND needle ten"], false);
    expect(after).toContain("INBOUND needle ten");
    expect(outsideComposer(after)).toBeUndefined();
    const { d, ref } = drafting(boxed(rows, false), after);
    expect(await flushInbox(d, ref)).toBe("queued");
  });

  test("an accepted inject with unreadable evidence is held, never retyped", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ` draft row ${i}`);
    const { d, ref, types } = drafting(boxed([]), boxed([...rows, " INBOUND needle ten"], false));
    expect(await flushInbox(d, ref)).toBe("held");
    expect(d.store.queued(ref)[0]!.attempt?.state).toBe("ambiguous");
    expect(await flushInbox(d, ref)).toBe("held");
    expect(types()).toBe(1);
  });

  test("a non-working status with a composer-less screen does not resend", async () => {
    const w = new World();
    const d = w.deps();
    const lead = w.addPane("w1:p1", "idle");
    lead.screen = " just a transcript, no composer";
    d.store.setRole("lead", href("w1:p1"));
    expect(await send(d, "lead", "INBOUND needle eleven", "cli")).toBe("QUEUED");
    expect(lead.received).toEqual([]);
    expect(w.calls.some((c) => c.argv[0] === "agent")).toBe(false);
  });
});
