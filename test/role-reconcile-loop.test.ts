import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { status, up } from "../src/cli-up.ts";
import { writeLeadSession } from "../src/lead-session.ts";
import { World, href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

const runStatus = (d: ReturnType<World["deps"]>) =>
  captureIo(async () => {
    await status(d);
    return 0;
  });

describe("loop panes and role-reconcile edges", () => {
  test("pane-mode up then status emits no STALE for duty-loop or hourly-loop", async () => {
    const w = new World();
    const d = w.deps();
    await captureIo(async () => {
      await up(d, "/w");
      return 0;
    });
    const { out } = await runStatus(d);
    expect(out).not.toContain("STALE duty-loop=");
    expect(out).not.toContain("STALE hourly-loop=");
    expect(d.store.roles()["duty-loop"]).toBeDefined();
    expect(d.store.roles()["hourly-loop"]).toBeDefined();
  });

  test("a shell+alive lead role is neither cleared nor rebound", async () => {
    const w = new World();
    const d = w.deps();
    w.addPane("w1:p1", "shell");
    w.addPane("w1:p2", "idle");
    d.store.setRole("lead", href("w1:p1"));
    writeLeadSession(d.store.root, href("w1:p2"), join(d.store.root, "lead.jsonl"));
    const { out } = await runStatus(d);
    expect(out).not.toContain("STALE lead=");
    expect(d.store.roles().lead).toEqual(href("w1:p1"));
    expect(out).toContain("lead=w1:p1 ");
  });

  test("a corrupt duty-starting at is not a grace", async () => {
    const w = new World();
    const d = w.deps();
    d.store.setRole("duty", href("w1:p9"));
    const state = join(d.store.root, "state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "duty-starting.json"), '{"at":"x"}');
    const { out } = await runStatus(d);
    expect(out).toContain("STALE duty=w1:p9: pane not found; cleared role");
    expect(d.store.roles().duty).toBeUndefined();
  });

  test("a shell+doubt lead is kept like up keeps it", async () => {
    const w = new World();
    w.addPane("w1:p1", "shell");
    w.tree = undefined;
    const d = w.deps();
    d.store.setRole("lead", href("w1:p1"));
    const { out } = await runStatus(d);
    expect(out).not.toContain("STALE lead=");
    expect(d.store.roles().lead).toEqual(href("w1:p1"));
  });
});
