import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { up } from "../src/cli-up.ts";
import { readLeadSession, writeLeadSession } from "../src/lead-session.ts";
import { projectDirName } from "../src/lead-swap-target.ts";
import { World, href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

const run = (d: ReturnType<World["deps"]>) =>
  captureIo(async () => {
    await up(d, "/w");
    return 0;
  });

const leadRun = (w: World): string =>
  String(
    w.calls
      .filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "run")
      .map((c) => String(c.argv.at(-1)))
      .find((command) => command.includes("lead.md")) ?? "",
  );

describe("a replacement lead follows the session pointer", () => {
  test("a dead registered lead resumes its pointed session in the new pane, and the pointer moves to the new ref", async () => {
    const w = new World();
    const d = w.deps();
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p9"));
    writeLeadSession(d.store.root, href("w1:p9"), session);
    const { out } = await run(d);
    expect(out).toContain("UP runtime=herdr lead=w1:p2");
    expect(leadRun(w)).toContain(`--session '${session}'`);
    expect(d.store.roles().lead).toEqual(href("w1:p2"));
    expect(readLeadSession(d.store.root)).toMatchObject({ ref: "w1:p2", session });
  });

  test("an unproven lead is kept, never replaced by a second resumer on the same transcript", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle");
    w.tree = undefined;
    const d = w.deps();
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p1"));
    writeLeadSession(d.store.root, href("w1:p1"), session);
    const { out } = await run(d);
    expect(out).toContain("UP lead unverified");
    expect(out).toContain("keeping w1:p1");
    expect(d.store.roles().lead).toEqual(href("w1:p1"));
    expect(leadRun(w)).toBe("");
    expect(w.calls.filter((c) => c.cmd === "herdr" && c.argv[1] === "create")).toEqual([]);
  });

  test("retire-old still resumes the pointer when the old lead is dead", async () => {
    const w = new World();
    const d = w.deps();
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p9"));
    writeLeadSession(d.store.root, href("w1:p9"), session);
    const { out } = await captureIo(async () => {
      await up(d, "/w", true);
      return 0;
    });
    expect(out).toContain("UP runtime=herdr lead=w1:p2");
    expect(leadRun(w)).toContain(`--session '${session}'`);
    expect(readLeadSession(d.store.root)).toMatchObject({ ref: "w1:p2", session });
  });

  test("retire-old on a dead shell opens a new pane with the pointer session", async () => {
    const w = new World();
    Object.assign(w.addPane("w1:p1", "shell"), { shellPid: 500, screen: "PS C:\\Users\\USER> " });
    w.tree = [{ pid: 500, exe: "powershell.exe" }];
    const d = w.deps();
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p1"));
    writeLeadSession(d.store.root, href("w1:p1"), session);
    await captureIo(async () => {
      await up(d, "/w", true);
      return 0;
    });
    expect(leadRun(w)).toContain(`--session '${session}'`);
    expect(d.store.roles().lead).toEqual(href("w1:p2"));
    expect(w.panes.has("w1:p1")).toBe(false);
  });

  test("retire-old on a live lead leaves no pointer to the retired session", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle");
    const d = w.deps();
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p1"));
    writeLeadSession(d.store.root, href("w1:p1"), session);
    w.onSleep = () => {
      const now = new Date();
      utimesSync(session, now, now);
    };
    await captureIo(async () => {
      await up(d, "/w", true);
      return 0;
    });
    expect(leadRun(w)).not.toContain("--session");
    expect(d.store.roles().lead).toEqual(href("w1:p2"));
    expect(readLeadSession(d.store.root)).toBeUndefined();
    expect(w.panes.has("w1:p1")).toBe(false);
  });

  test("a truly new lead records the transcript that appears after it opened", async () => {
    const w = new World();
    const d = w.deps();
    const root = join(d.store.root, "sessions");
    const cwd = "/w";
    const session = join(root, projectDirName(cwd), "fresh.jsonl");
    const previous = process.env["DORI_OMO_SESSIONS"];
    process.env["DORI_OMO_SESSIONS"] = root;
    mkdirSync(join(root, projectDirName(cwd)), { recursive: true });
    w.onSleep = () => {
      if (readLeadSession(d.store.root) !== undefined) return;
      writeFileSync(session, '{"type":"session"}\n');
    };
    try {
      const { out } = await run(d);
      expect(out).toContain("UP runtime=herdr lead=w1:p2");
      expect(leadRun(w)).not.toContain("--session");
      expect(readLeadSession(d.store.root)).toMatchObject({ ref: "w1:p2", session });
    } finally {
      if (previous === undefined) delete process.env["DORI_OMO_SESSIONS"];
      else process.env["DORI_OMO_SESSIONS"] = previous;
    }
  });

  test("retire-old on an unproven lead keeps it instead of retiring", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle");
    w.tree = undefined;
    const d = w.deps();
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p1"));
    writeLeadSession(d.store.root, href("w1:p1"), session);
    const { out } = await captureIo(async () => {
      await up(d, "/w", true);
      return 0;
    });
    expect(out).toContain("UP lead unverified");
    expect(out).toContain("keeping w1:p1");
    expect(d.store.roles().lead).toEqual(href("w1:p1"));
    expect(leadRun(w)).toBe("");
    expect(readLeadSession(d.store.root)).toMatchObject({ ref: "w1:p1", session });
  });

  test("a new lead whose transcript is never recorded clears the stale pointer", async () => {
    const w = new World();
    const d = w.deps();
    const old = join(d.store.root, "old.jsonl");
    writeFileSync(old, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p9"));
    writeLeadSession(d.store.root, href("w1:p1"), old);
    const root = join(d.store.root, "empty-sessions");
    mkdirSync(root, { recursive: true });
    const previous = process.env["DORI_OMO_SESSIONS"];
    process.env["DORI_OMO_SESSIONS"] = root;
    w.onSleep = () => {};
    try {
      const { out } = await run(d);
      expect(out).toContain("UP runtime=herdr lead=w1:p2");
      expect(d.store.roles().lead).toEqual(href("w1:p2"));
      expect(readLeadSession(d.store.root)).toBeUndefined();
      expect(leadRun(w)).not.toContain("--session");
    } finally {
      if (previous === undefined) delete process.env["DORI_OMO_SESSIONS"];
      else process.env["DORI_OMO_SESSIONS"] = previous;
    }
  });

  test("a pointer-named live pane is adopted when roles.lead is absent", async () => {
    const w = new World();
    w.addPane("w1:p5", "idle");
    const d = w.deps();
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    writeLeadSession(d.store.root, href("w1:p5"), session);
    d.store.clearRole("lead");
    const { out } = await run(d);
    expect(out).toContain("UP lead adopted w1:p5 from the session pointer");
    expect(d.store.roles().lead).toEqual(href("w1:p5"));
    expect(leadRun(w)).toBe("");
  });
});
