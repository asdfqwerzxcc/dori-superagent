import { test, expect } from "bun:test";
import { WorkingView, type Message } from "../src/working-view.ts";
const call = (view: WorkingView, action: string, key = "", note = "", offset = 0) =>
  view.run({ action, key, note, offset });
const result = (id: string, text: string): Message => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "Read",
  content: [{ type: "text", text }],
});

test("capture shortens the first view, keeps the raw result and preserves call pairing", () => {
  const view = new WorkingView();
  const raw = [{ role: "user", content: "direction" }, result("one", "start" + "x".repeat(7000) + "needle")];
  const before = JSON.stringify(raw);
  call(view, "capture", "read", "needle");
  const shown = view.project(raw);
  expect(shown[0]).toBe(raw[0]);
  expect(shown[1]?.toolCallId).toBe("one");
  expect(JSON.stringify(shown)).toContain("needle");
  expect(JSON.stringify(shown).length).toBeLessThan(500);
  expect(view.project(raw)).toEqual(shown);
  expect(JSON.stringify(raw)).toBe(before);
  expect(call(view, "inspect", "one", "", 7005)).toMatchObject({ text: "needle" });
  call(view, "restore", "one");
  expect(view.project(raw)).toEqual(raw);
  call(view, "undo");
  expect(view.project(raw)).toEqual(shown);
  view.project([]);
  expect(call(view, "inspect", "one")).toMatchObject({ from: 0, next: 6000 });
  call(view, "release", "one");
  expect(call(view, "inspect", "one")).toEqual({ status: "unknown_result" });
});

test("fold is reversible and never transfers to a reused or ambiguous result ID", () => {
  const view = new WorkingView();
  const raw = [result("a", "one"), result("b", "two")];
  view.project(raw);
  call(view, "fold", "a", "summary", 2);
  const folded = JSON.stringify(view.project(raw));
  expect(folded).toContain("summary");
  expect(folded).not.toContain("two");
  call(view, "undo");
  expect(view.project(raw)).toEqual(raw);
  call(view, "fold", "a", "stale");
  const revised = [result("a", "changed")];
  expect(view.project(revised)).toEqual(revised);
  expect(call(view, "undo")).toEqual({ status: "no_change" });
  const duplicates = [...raw, ...raw];
  expect(view.project(duplicates)).toEqual(duplicates);
  expect(call(view, "inspect", "a")).toMatchObject({ status: "unknown_result" });
});

test("the transcript excludes hidden reasoning and captures leave errors and non-text alone", () => {
  const view = new WorkingView();
  const hidden = { type: "thinking", text: "hidden" };
  const raw = [
    {
      role: "assistant",
      content: [hidden, { type: "text", text: "private", hidden: true }, { type: "text", text: "visible" }],
    },
    { ...result("e", "failure"), isError: true },
    { ...result("image", ""), content: [{ type: "image", data: "pixels" }] },
  ];
  call(view, "capture", "*");
  expect(view.project(raw)).toEqual(raw);
  expect(view.meter().armed).toBe(1);
  const rows = JSON.stringify(call(view, "transcript"));
  expect(rows).not.toMatch(/hidden|private|pixels/);
  expect(rows).toContain("visible");
  expect(call(view, "fold", "e", "mask")).toMatchObject({ status: "invalid_range" });
});
