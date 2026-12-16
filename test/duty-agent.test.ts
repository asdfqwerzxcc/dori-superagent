import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { up } from "../src/cli-up.ts";
import { readLeadSession, writeLeadSession } from "../src/lead-session.ts";
import { processStartTimeMs } from "../src/process-liveness.ts";
import { writeSupervisorRecord } from "../src/supervisors.ts";
import { World, href } from "./fake.ts";
import { terminal } from "./fake-hc.ts";
import { captureIo } from "./inbox-setup.ts";
import { beat } from "./supervisor-fixtures.ts";

function supervised(d: ReturnType<World["deps"]>): void {
  const root = d.store.root;
  beat(root, "supervisor-heartbeat");
  const at = Date.now();
  writeSupervisorRecord(root, {
    name: "supervisor",
    pid: process.ppid,
    startedAt: processStartTimeMs(process.ppid) ?? at,
    units: [],
    at,
  });
}

const run = (d: ReturnType<World["deps"]>) =>
  captureIo(async () => {
    await up(d, "/w");
    return 0;
  });

const dutyRuns = (w: World): string[] =>
  w.calls
    .filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "run")
    .map((c) => String(c.argv.at(-1)))
    .filter((command) => command.includes("duty.md"));

describe("the supervised duty agent", () => {
  test("dori up opens exactly one duty agent with the lead ref and the no-second-loop kickoff", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    writeLeadSession(d.store.root, href("w1:p2"), session);
    const { out } = await run(d);
    expect(out).toContain("UP loops are supervised; duty=w1:p3");
    expect(d.store.roles()).toEqual({ lead: href("w1:p2"), duty: href("w1:p3") });
    const runs = dutyRuns(w);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain("duty.md");
    expect(runs[0]).toContain("lead=w1:p2");
    expect(runs[0]).toContain(`lead-session=${session}`);
    expect(runs[0]).toContain("supervisor 유닛");
    expect(runs[0]).toContain("새 `cli.ts duty`를 띄우지 마라");
    expect(runs[0]).not.toContain("duty --interval");
  });

  test("a repeated up reuses the one duty agent instead of opening a second", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    await run(d);
    await run(d);
    expect(dutyRuns(w)).toHaveLength(1);
    expect(d.store.roles().duty).toEqual(href("w1:p3"));
  });

  test("a stale duty role is cleared and replaced by one live agent", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    d.store.setRole("duty", href("w1:p9"));
    await run(d);
    expect(d.store.roles().duty).toEqual(href("w1:p3"));
    expect(dutyRuns(w)).toHaveLength(1);
  });

  test("hc never adopts a live duty from another home's group", async () => {
    const w = new World();
    const d = w.deps({ runtime: "hc" });
    supervised(d);
    w.hc.terminals.set(
      "t9",
      terminal({ name: "duty", pid: 777, labels: { ["dori.group"]: "other-home", ["dori.role"]: "duty" } }),
    );
    await run(d);
    expect(d.store.roles().duty).not.toEqual({ runtime: "hc", id: "t9" });
    expect(w.hc.terminals.get("t9")?.state).toBe("live");
  });

  test("hc opens the duty agent with no parent and no notify", async () => {
    const w = new World();
    const d = w.deps({ runtime: "hc" });
    supervised(d);
    await run(d);
    const runs = w.calls.filter((c) => c.cmd === "hc" && c.argv[1] === "run").map((c) => c.argv);
    const duty = runs.find((argv) => argv.some((a) => a === "dori.role=duty")) ?? [];
    expect(duty).toContain("--no-parent");
    expect(duty).toContain("--no-notify");
    expect(w.hc.calls.some((c) => c[0] === "send" && String(c.at(-1)).includes("duty.md"))).toBe(true);
  });
});

describe("a new lead hands the duty agent the session path", () => {
  test("the kickoff carries the pointer recorded for the new lead", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p9"));
    writeLeadSession(d.store.root, href("w1:p9"), session);
    await run(d);
    expect(readLeadSession(d.store.root)).toMatchObject({ ref: "w1:p2", session });
    expect(dutyRuns(w)[0]).toContain(`lead-session=${session}`);
  });
});
