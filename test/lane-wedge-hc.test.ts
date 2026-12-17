import { describe, expect, test } from "bun:test";
import { mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import type { Deps } from "../src/harness.ts";
import { WEDGE_SILENT_MS, checkWedge } from "../src/lane-wedge.ts";
import { startLane } from "../src/lanes.ts";
import { projectDirName } from "../src/lead-swap-target.ts";
import type { Proc } from "../src/lead-process-list.ts";
import type { Lane } from "../src/store-types.ts";
import { setup } from "./harness-setup.ts";

const MIN = 60_000;

const omoScreen = (status: string): string =>
  [
    "",
    " Todo",
    " Brief",
    " [•] work",
    `── • ${status} ──────────────────────────────────────────────`,
    "────────────────────────────────────────────────────────────",
    "❯",
    "────────────────────────────────────────────────────────────",
    "~/work/project • lane • CH99% • $0.000 (auto)",
    "(😺 OmO Native by Q Kim) done",
    "",
  ].join("\n");

const transcript = (d: Deps, lane: Lane, mtimeMs: number): void => {
  const cwd = lane.worktree ?? lane.cwd;
  const dir = join(d.omoSessions!, projectDirName(cwd));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${lane.key}.jsonl`);
  writeFileSync(
    path,
    `${[
      JSON.stringify({ type: "session", cwd }),
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          content: `Read your brief at ${lane.brief} and execute it. Your lane key is ${lane.key}.`,
        },
      }),
      "",
    ].join("\n")}`,
  );
  utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
  expect(statSync(path).mtimeMs).toBe(mtimeMs);
};

const agentTree: Proc[] = [
  { pid: 900, command: "powershell" },
  { pid: 4242, command: "omo.exe", parent: 900 },
  { pid: 4300, command: "node C:/x/omo-ai/bin/omo.js", parent: 4242 },
];

describe("duty wedge detection on hc lanes (pane turn token)", () => {
  test("frozen hc turn + silent transcript + no child process alerts after the silent window", async () => {
    const { w, d, lead, brief } = setup({ runtime: "hc" });
    const lane = await startLane(d, "hc-wedge", brief, { group: "g1" });
    const term = w.hc.terminals.get(lane.sessionRef.id)!;
    term.status = { state: "working", app: "omo" };
    term.turn = 2;
    term.foreground = { name: "omo.exe", argv: ["omo.exe"], pid: 4242 };
    term.screen = omoScreen("Running eval (33s • esc to interrupt)");
    transcript(d, lane, lane.createdAt);
    w.processes = async () => agentTree;

    w.clock = lane.createdAt;
    expect(await dutyTick(d)).toEqual([]);
    w.clock = lane.createdAt + 5 * MIN;
    expect(await dutyTick(d)).toContainEqual({ lane: lane.key, action: "demoted", detail: expect.any(String) });
    expect(lead.received.filter((m) => m.startsWith("[WEDGED hc-wedge]"))).toEqual([]);

    w.clock = lane.createdAt + WEDGE_SILENT_MS;
    expect(await dutyTick(d)).toContainEqual({
      lane: lane.key,
      action: "wedged",
      detail: expect.stringContaining("pane turn frozen"),
    });
    expect(lead.received.filter((m) => m.startsWith("[WEDGED hc-wedge]"))).toHaveLength(1);
    expect(d.store.lane(lane.key)!.lastTranscriptAt).toBe(lane.createdAt);
    expect(d.store.lane(lane.key)!.wedge).toMatchObject({ turn: 2 });
  });

  test("an hc turn token that advances restarts the frozen clock", async () => {
    const { w, d, lead, brief } = setup({ runtime: "hc" });
    const lane = await startLane(d, "hc-turn-moved", brief, { group: "g1" });
    const term = w.hc.terminals.get(lane.sessionRef.id)!;
    term.status = { state: "working", app: "omo" };
    term.turn = 2;
    term.foreground = { name: "omo.exe", argv: ["omo.exe"], pid: 4242 };
    term.screen = omoScreen("Running eval (33s • esc to interrupt)");
    transcript(d, lane, lane.createdAt);
    w.processes = async () => agentTree;

    w.clock = lane.createdAt;
    await dutyTick(d);
    w.clock = lane.createdAt + 5 * MIN;
    term.turn = 3;
    await dutyTick(d);
    w.clock = lane.createdAt + WEDGE_SILENT_MS;
    expect((await dutyTick(d)).filter((e) => e.action === "wedged")).toEqual([]);
    expect(lead.received.filter((m) => m.startsWith("[WEDGED hc-turn-moved]"))).toEqual([]);

    w.clock = lane.createdAt + 5 * MIN + WEDGE_SILENT_MS;
    expect(await dutyTick(d)).toContainEqual({ lane: lane.key, action: "wedged", detail: expect.any(String) });
    expect(lead.received.filter((m) => m.startsWith("[WEDGED hc-turn-moved]"))).toHaveLength(1);
    expect(d.store.lane(lane.key)!.wedge).toMatchObject({ turn: 3 });
  });

  test("a lane that reported WAITING and then wedges in a working turn is caught too", async () => {
    const { w, d, lead, brief } = setup({ runtime: "hc" });
    const lane = await startLane(d, "hc-waiting-wedge", brief, { group: "g1" });
    const term = w.hc.terminals.get(lane.sessionRef.id)!;
    term.status = { state: "working", app: "omo" };
    term.turn = 4;
    term.foreground = { name: "omo.exe", argv: ["omo.exe"], pid: 4242 };
    term.screen = omoScreen("Running eval (33s • esc to interrupt)");
    const record = d.store.lane(lane.key)!;
    record.status = "waiting";
    d.store.saveLane(record);
    transcript(d, lane, lane.createdAt);
    w.processes = async () => agentTree;

    w.clock = lane.createdAt;
    expect(await dutyTick(d)).toEqual([]);
    w.clock = lane.createdAt + WEDGE_SILENT_MS;
    expect(await dutyTick(d)).toContainEqual({ lane: lane.key, action: "wedged", detail: expect.any(String) });
    expect(lead.received.filter((m) => m.startsWith("[WEDGED hc-waiting-wedge]"))).toHaveLength(1);
  });

  test("a migration that starts during the pane read leaves the lane untouched", async () => {
    const { w, d, lead, brief } = setup({ runtime: "hc" });
    const lane = await startLane(d, "hc-migrate-race", brief, { group: "g1" });
    const term = w.hc.terminals.get(lane.sessionRef.id)!;
    term.status = { state: "working", app: "omo" };
    term.turn = 2;
    term.foreground = { name: "omo.exe", argv: ["omo.exe"], pid: 4242 };
    term.screen = omoScreen("Running eval (33s • esc to interrupt)");
    transcript(d, lane, lane.createdAt);
    w.processes = async () => agentTree;
    const probe = await d.runtimes.for(lane.sessionRef).probe(lane.sessionRef);
    const procs = async () => w.processes?.();

    expect((await checkWedge(d, lane, probe, lane.createdAt, procs)).wedged).toBe(false);
    expect(d.store.lane(lane.key)!.wedge).toBeDefined();
    const originalExec = w.hc.exec;
    Object.defineProperty(w.hc, "exec", {
      value: async (cmd: string, argv: readonly string[]) => {
        if (argv[1] === "read") d.store.saveLane({ ...d.store.lane(lane.key)!, migration: true });
        return originalExec(cmd, argv);
      },
    });

    const raced = await checkWedge(d, lane, probe, lane.createdAt + WEDGE_SILENT_MS, procs);

    expect(raced).toEqual({ wedged: false, alert: false });
    const after = d.store.lane(lane.key)!;
    expect(after.migration).toBe(true);
    expect(after.log.some((e) => e.kind === "wedged")).toBe(false);
    expect(after.wedge?.alertedAt).toBeUndefined();
    expect(lead.received.filter((m) => m.startsWith("[WEDGED hc-migrate-race]"))).toEqual([]);
  });

  test("a lane record updated while awaiting the process table is not overwritten", async () => {
    const { w, d, lead, brief } = setup({ runtime: "hc" });
    const lane = await startLane(d, "hc-procs-race", brief, { group: "g1" });
    const term = w.hc.terminals.get(lane.sessionRef.id)!;
    term.status = { state: "working", app: "omo" };
    term.turn = 2;
    term.foreground = { name: "omo.exe", argv: ["omo.exe"], pid: 4242 };
    term.screen = omoScreen("Running eval (33s • esc to interrupt)");
    transcript(d, lane, lane.createdAt);
    w.processes = async () => agentTree;
    const probe = await d.runtimes.for(lane.sessionRef).probe(lane.sessionRef);
    const table = async () => w.processes?.();
    expect((await checkWedge(d, lane, probe, lane.createdAt, table)).wedged).toBe(false);
    const concurrentAt = lane.createdAt + 60_000;
    const racing: typeof table = async () => {
      const current = d.store.lane(lane.key)!;
      d.store.saveLane({
        ...current,
        status: "ready",
        final: { text: "finished while wedge checked", evidence: ["file://brief.md"], at: concurrentAt },
        migration: true,
        log: [...current.log, { at: concurrentAt, kind: "report", text: "concurrent report" }],
      });
      return w.processes?.();
    };

    const raced = await checkWedge(d, lane, probe, lane.createdAt + WEDGE_SILENT_MS, racing);

    expect(raced).toEqual({ wedged: false, alert: false });
    const after = d.store.lane(lane.key)!;
    expect(after.status).toBe("ready");
    expect(after.final).toEqual({
      text: "finished while wedge checked",
      evidence: ["file://brief.md"],
      at: concurrentAt,
    });
    expect(after.migration).toBe(true);
    expect(after.log.at(-1)).toEqual({ at: concurrentAt, kind: "report", text: "concurrent report" });
    expect(after.wedge?.alertedAt).toBeUndefined();
    expect(after.log.some((e) => e.kind === "wedged")).toBe(false);
    expect(lead.received.filter((m) => m.startsWith("[WEDGED hc-procs-race]"))).toEqual([]);
  });
});
