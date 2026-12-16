import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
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

  test("an unproven lead resumes the same session instead of opening a blank one", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle");
    w.tree = undefined;
    const d = w.deps();
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p1"));
    writeLeadSession(d.store.root, href("w1:p1"), session);
    const { out } = await run(d);
    expect(out).toContain("UP lead unproven");
    expect(leadRun(w)).toContain(`--session '${session}'`);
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
});
