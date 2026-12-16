import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { up } from "../src/cli-up.ts";
import { dutyCommand } from "../src/duty-agent.ts";
import { readLeadSession, writeLeadSession } from "../src/lead-session.ts";
import { clearLeadStarting } from "../src/lead-starting.ts";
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

  test("a repeated up reuses the one duty agent while it is still starting", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    await run(d);
    clearLeadStarting(d.store.root);
    const leadPane = w.panes.get("w1:p2")!;
    leadPane.status = "idle";
    leadPane.shellPid = 900;
    w.tree = [
      { pid: 100, exe: "powershell.exe" },
      { pid: 900, exe: "powershell.exe" },
      { pid: 901, parent: 900, exe: "omo.exe" },
    ];
    const second = await run(d);
    expect(second.out).not.toContain("UP lead starting");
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

  test("a lost herdr role adopts the renamed live duty pane", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    await run(d);
    const duty = d.store.roles().duty;
    expect(duty).toEqual(href("w1:p3"));
    clearLeadStarting(d.store.root);
    w.panes.get("w1:p2")!.status = "idle";
    d.store.clearRole("duty");
    const tabs = w.calls.filter((c) => c.cmd === "herdr" && c.argv[0] === "tab" && c.argv[1] === "create").length;
    await run(d);
    expect(d.store.roles().duty).toEqual(duty);
    expect(w.calls.filter((c) => c.cmd === "herdr" && c.argv[0] === "tab" && c.argv[1] === "create")).toHaveLength(
      tabs,
    );
    expect(dutyRuns(w)).toHaveLength(1);
  });

  test("a lost hc role adopts the labelled live duty terminal", async () => {
    const w = new World();
    const d = w.deps({ runtime: "hc" });
    supervised(d);
    w.tree = [
      { pid: 900, exe: "powershell.exe" },
      { pid: 901, parent: 900, exe: "omo.exe" },
    ];
    await run(d);
    const duty = d.store.roles().duty;
    expect(duty).toBeDefined();
    clearLeadStarting(d.store.root);
    w.hc.terminals.get("t1")!.status = { state: "idle", app: "omo" };
    d.store.clearRole("duty");
    const runs = w.calls.filter((c) => c.cmd === "hc" && c.argv[1] === "run").length;
    await run(d);
    expect(d.store.roles().duty).toEqual(duty);
    expect(w.calls.filter((c) => c.cmd === "hc" && c.argv[1] === "run")).toHaveLength(runs);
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

describe("re-notifying a reused duty after a lead replacement", () => {
  test("supervised mode queues the new lead ref and its session path", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    w.addPane("w1:p3", "idle");
    d.store.setRole("duty", href("w1:p3"));
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p9"));
    writeLeadSession(d.store.root, href("w1:p9"), session);
    await run(d);
    expect(d.store.roles()).toEqual({ lead: href("w1:p2"), duty: href("w1:p3") });
    const queued = d.store.queued(href("w1:p3"));
    expect(queued).toHaveLength(1);
    expect(queued[0]?.text).toContain("lead=w1:p2");
    expect(queued[0]?.text).toContain(`lead-session=${session}`);
    expect(queued[0]?.text).toContain("supervisor 유닛에서");
  });

  test("pane mode queues the same lead and session without the supervised wording", async () => {
    const w = new World();
    const d = w.deps();
    w.addPane("w1:p3", "idle");
    d.store.setRole("duty", href("w1:p3"));
    const session = join(d.store.root, "lead.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", href("w1:p9"));
    writeLeadSession(d.store.root, href("w1:p9"), session);
    await run(d);
    const queued = d.store.queued(href("w1:p3"));
    expect(queued).toHaveLength(1);
    expect(queued[0]?.text).toContain("lead=w1:p2");
    expect(queued[0]?.text).toContain(`lead-session=${session}`);
    expect(queued[0]?.text).not.toContain("supervisor 유닛에서");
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

  describe("duty kickoff and reuse edges", () => {
    test("the kickoff is quoted for the pane shell, apostrophes included", () => {
      const command = dutyCommand(() => "omo --x", href("w1:p1"), "/h", true)("/tmp/it's.jsonl");
      expect(command).toContain(process.platform === "win32" ? "it''s" : "it'\\''s");
      expect(command).toContain("lead=w1:p1");
    });

    test("a pane-mode duty reused under a supervisor gets the supervised kickoff", async () => {
      const w = new World();
      const d = w.deps();
      w.addPane("w1:p3", "idle");
      d.store.setRole("duty", href("w1:p3"));
      await run(d);
      d.store.saveInbox(href("w1:p3"), []);
      clearLeadStarting(d.store.root);
      w.panes.get("w1:p2")!.status = "idle";
      supervised(d);
      await run(d);
      const queued = d.store.queued(href("w1:p3"));
      expect(queued).toHaveLength(1);
      expect(queued[0]?.text).toContain("lead=w1:p2");
      expect(queued[0]?.text).toContain("supervisor 유닛에서");
    });
  });

  test("repeated up does not enqueue the same duty notification twice", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    await run(d);
    d.store.saveInbox(d.store.roles().duty!, []);
    clearLeadStarting(d.store.root);
    w.panes.get("w1:p2")!.status = "idle";
    await run(d);
    expect(d.store.queued(d.store.roles().duty!)).toEqual([]);
  });
});
