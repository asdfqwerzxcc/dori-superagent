import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backlogAdd, backlogImport } from "../src/backlog.ts";
import { main } from "../src/cli.ts";
import { setup } from "./harness-setup.ts";
import { setup as loopSetup } from "./loop-setup.ts";

const ALLOWED = "web | app:vault | app:bridge | app:confirm | none";

function withBrief(text: string) {
  const s = setup();
  writeFileSync(s.brief, text);
  const start = () => main(["start", "a-lane", "--brief", s.brief], s.d);
  const add = () => main(["backlog", "add", "an-item", "--brief", s.brief, "--cwd", s.d.store.root], s.d);
  return { ...s, start, add };
}

describe("brief placement gate", () => {
  const NO_LINE = "has no 'Placement:' line";
  const NO_WHY = "also needs a 'Why app:' line";

  test.each([
    ["no Placement line", "Fix the login.\n", NO_LINE, ALLOWED],
    ["an empty Placement line", "Placement:   \nFix the login.\n", NO_LINE, ALLOWED],
    ["an unknown placement", "Placement: mobile\n", "'Placement: mobile' is not a value", ALLOWED],
    ["an app part that is not listed", "Placement: app:chat\nWhy app: x\n", "'Placement: app:chat' is", ALLOWED],
    ["app:* with no Why app line", "Placement: app:vault\n", NO_WHY, "app:vault"],
    ["app:* with a blank Why app line", "Placement: app:bridge\nWhy app:  \n", NO_WHY, "app:bridge"],
  ])("start and backlog add refuse a brief with %s, before opening or saving anything", async (_, text, why, names) => {
    const { w, d, lead, start, add } = withBrief(text);
    for (const run of [start, add]) {
      await expect(run()).rejects.toThrow(why);
      await expect(run()).rejects.toThrow(names);
    }
    expect(d.store.lane("a-lane")).toBeUndefined();
    expect(d.store.item("an-item")).toBeUndefined();
    expect(w.calls).toEqual([]);
    expect(lead.received).toEqual([]);
  });

  test.each([
    ["web", "Placement: web\nFix the login.\n"],
    ["none", "Placement: none\nQA the release.\n"],
    ["app:* with a reason", "Goal: x\nPlacement: app:confirm\nWhy app: the prompt lives in the desktop app\n"],
  ])("start and backlog add take a brief with %s", async (_, text) => {
    const { d, start, add } = withBrief(text);
    expect(await start()).toBe(0);
    expect(d.store.lane("a-lane")!.status).toBe("working");
    expect(await add()).toBe(0);
    expect(d.store.item("an-item")!.status).toBe("open");
  });
});

describe("placement in the hourly loop and in import", () => {
  test("the loop does not start an item whose brief has no valid Placement and tells the lead it needs one", async () => {
    const { d, lead, add, tick } = loopSetup();
    const bare = join(d.store.root, "bare.md");
    writeFileSync(bare, "Do the other thing.\nPlacement: app:vault\n");
    backlogAdd(d, "no-why", bare, { cwd: d.store.root, priority: 1 });
    add("placed", { priority: 5 });
    const run = await tick();
    expect(run.started).toEqual(["placed (p5)"]);
    expect(run.findings).toHaveLength(1);
    expect(run.findings[0]).toStartWith("no-why needs Placement, not started: ");
    expect(run.findings[0]).toContain("also needs a 'Why app:' line");
    expect(d.store.item("no-why")).toMatchObject({ status: "open", attempts: 0 });
    expect(d.store.item("no-why")!.startFailures).toBeUndefined();
    expect(d.store.lane("no-why")).toBeUndefined();
    expect(lead.received.some((m) => m.startsWith("[LOOP ") && m.includes("no-why needs Placement"))).toBe(true);
  });

  test("import refuses an issue whose body has no valid Placement: no item, reported by source", async () => {
    const { w, d } = loopSetup();
    w.gh = () => ({
      code: 0,
      stdout: JSON.stringify([
        { number: 1, title: "No place", body: "steps", labels: [{ name: "dori" }] },
        { number: 2, title: "Bad place", body: "Placement: mobile", labels: [{ name: "dori" }] },
        { number: 3, title: "Placed", body: "Placement: web", labels: [{ name: "dori" }] },
      ]),
    });
    expect(await backlogImport(d, "acme/web-app", "dori", d.store.root)).toEqual({
      added: ["web-app-3"],
      needsPlacement: ["acme/web-app#1", "acme/web-app#2"],
      capped: false,
    });
    expect(d.store.item("web-app-1")).toBeUndefined();
    expect(d.store.item("web-app-2")).toBeUndefined();
    expect(existsSync(d.store.loopPath("import-web-app-1.md"))).toBe(false);
  });

  test("an imported app:* placement keeps its Why app line above the quoted issue body", async () => {
    const { w, d } = loopSetup();
    w.gh = () => ({
      code: 0,
      stdout: JSON.stringify([
        {
          number: 7,
          title: "Vault prompt",
          body: "Placement: app:vault\nWhy app: the prompt is stored in the desktop vault\n\nsteps",
          labels: [{ name: "dori" }],
        },
      ]),
    });
    expect(await backlogImport(d, "acme/web-app", "dori", d.store.root)).toMatchObject({
      added: ["web-app-7"],
      needsPlacement: [],
    });
    const brief = Bun.file(d.store.item("web-app-7")!.brief).text();
    expect(await brief).toStartWith("Placement: app:vault\nWhy app: the prompt is stored in the desktop vault\n");
  });
});
