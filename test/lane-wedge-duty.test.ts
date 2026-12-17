import { describe, expect, test } from "bun:test";
import { mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import { WEDGE_SILENT_MS } from "../src/lane-wedge.ts";
import { projectDirName } from "../src/lead-swap-target.ts";
import type { Proc } from "../src/lead-process-list.ts";
import { ready, startLane } from "../src/lanes.ts";
import type { Deps } from "../src/harness.ts";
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

const transcript = (d: Deps, lane: Lane, mtimeMs: number): number => {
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
  return statSync(path).mtimeMs;
};

const agentTree = (extra: Proc[] = []): Proc[] => [
  { pid: 100, command: "powershell" },
  { pid: 101, command: "omo", parent: 100 },
  { pid: 102, command: "node C:/x/omo-ai/bin/omo.js", parent: 101 },
  ...extra,
];

async function frozenLane(key: string, statusLine: string) {
  const s = setup();
  const lane = await startLane(s.d, key, s.brief, { group: "w1" });
  const pane = s.w.panes.get(lane.paneId)!;
  pane.status = "working";
  pane.screen = omoScreen(statusLine);
  const last = transcript(s.d, lane, lane.createdAt);
  s.w.processes = async () => agentTree();
  return { ...s, lane, pane, last };
}

const wedgedNotices = (received: string[], key: string): string[] =>
  received.filter((m) => m.startsWith(`[WEDGED ${key}]`));

describe("duty wedge detection on the two observed cases", () => {
  test("case 1: Running eval (33s) frozen, transcript silent 40+ min, no child process -> WEDGED once", async () => {
    const { w, d, lead, lane } = await frozenLane("omostats-monthly-windows", "Running eval (33s • esc to interrupt)");
    w.clock = lane.createdAt;
    expect(await dutyTick(d)).toEqual([]);
    w.clock = lane.createdAt + 5 * MIN;
    expect(await dutyTick(d)).toContainEqual({ lane: lane.key, action: "demoted", detail: expect.any(String) });
    expect(wedgedNotices(lead.received, lane.key)).toEqual([]);

    w.clock = lane.createdAt + WEDGE_SILENT_MS;
    const events = await dutyTick(d);
    expect(events).toContainEqual({
      lane: lane.key,
      action: "wedged",
      detail: expect.stringContaining("transcript silent 10 min"),
    });
    const notices = wedgedNotices(lead.received, lane.key);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("no worktree child process");
    expect(notices[0]).toContain("pane turn frozen");
    expect(notices[0]).toContain(`dori recover ${lane.key}`);
    const record = d.store.lane(lane.key)!;
    expect(record.lastTranscriptAt).toBe(lane.createdAt);
    expect(record.log.at(-1)).toMatchObject({ kind: "wedged" });

    w.clock = lane.createdAt + 40 * MIN;
    const later = await dutyTick(d);
    expect(later.filter((e) => e.lane === lane.key && e.action.startsWith("nudge"))).toEqual([]);
    expect(later.filter((e) => e.lane === lane.key && e.action === "escalated")).toEqual([]);
    expect(wedgedNotices(lead.received, lane.key)).toHaveLength(1);
    expect(lead.received.filter((m) => m.includes(`[ESCALATE ${lane.key}]`))).toEqual([]);
  });

  test("case 2: a READY lane whose follow-up turn shows Working (7s) frozen for 90 min is WEDGED", async () => {
    const s = setup();
    const lane = await startLane(s.d, "lead-inbound-swallowed-2", s.brief, { group: "w1" });
    const pane = s.w.panes.get(lane.paneId)!;
    await ready(s.d, lane.key, "done", ["docs/session-wedge.md"]);
    const lastWrite = lane.createdAt + 16 * MIN;
    s.w.clock = lastWrite;
    transcript(s.d, lane, lastWrite);
    pane.status = "working";
    pane.screen = omoScreen("Working (7s • esc to interrupt)");
    s.w.processes = async () => agentTree();
    expect(await dutyTick(s.d)).toEqual([]);
    expect(wedgedNotices(s.lead.received, lane.key)).toEqual([]);

    s.w.clock = lastWrite + 90 * MIN;
    const events = await dutyTick(s.d);
    expect(events).toContainEqual({ lane: lane.key, action: "wedged", detail: expect.any(String) });
    expect(wedgedNotices(s.lead.received, lane.key)).toHaveLength(1);
    expect(s.d.store.lane(lane.key)!.lastTranscriptAt).toBe(lastWrite);
  });
});

describe("what must not be called wedged", () => {
  test("a normally long eval with a child process running in the worktree is not wedged", async () => {
    const { w, d, lead, lane } = await frozenLane("long-eval", "Running eval (15m • esc to interrupt)");
    w.processes = async () => agentTree([{ pid: 104, command: "bun.exe test ./test/", parent: 102 }]);
    for (const min of [0, 5, 10, 20, 30]) {
      w.clock = lane.createdAt + min * MIN;
      const events = await dutyTick(d);
      expect(events.filter((e) => e.action === "wedged")).toEqual([]);
    }
    expect(wedgedNotices(lead.received, lane.key)).toEqual([]);
    expect(d.store.lane(lane.key)!.log.some((e) => e.kind === "wedged")).toBe(false);
  });

  test("an eval whose pane timer keeps repainting stays working and is not wedged", async () => {
    const { w, d, lead, lane, pane } = await frozenLane("repainting", "Running eval (1s • esc to interrupt)");
    for (const min of [0, 5, 10, 15, 20]) {
      w.clock = lane.createdAt + min * MIN;
      pane.screen = omoScreen(`Running eval (${min * 60 + 1}s • esc to interrupt)`);
      expect((await dutyTick(d)).filter((e) => e.action === "wedged")).toEqual([]);
    }
    expect(d.store.lane(lane.key)!.status).toBe("working");
    expect(wedgedNotices(lead.received, lane.key)).toEqual([]);
  });

  test("a frozen pane repaint while the transcript keeps growing is activity, never a wedge", async () => {
    const { w, d, lead, lane } = await frozenLane("repaint-only", "Working (7s • esc to interrupt)");
    for (const min of [0, 5, 10, 15]) {
      w.clock = lane.createdAt + min * MIN;
      if (min > 0) transcript(d, lane, w.clock);
      const events = await dutyTick(d);
      expect(events.filter((e) => e.action === "wedged" || e.action === "demoted")).toEqual([]);
    }
    expect(d.store.lane(lane.key)!.status).toBe("working");
    expect(wedgedNotices(lead.received, lane.key)).toEqual([]);
  });

  test("an unreadable process table is doubt, and no transcript file is no signal", async () => {
    const noTable = await frozenLane("doubt-table", "Working (7s • esc to interrupt)");
    noTable.w.processes = undefined;
    const noFile = setup();
    const fileLane = await startLane(noFile.d, "no-transcript", noFile.brief, { group: "w1" });
    const filePane = noFile.w.panes.get(fileLane.paneId)!;
    filePane.status = "working";
    filePane.screen = omoScreen("Working (7s • esc to interrupt)");
    noFile.w.processes = async () => agentTree();
    for (const min of [0, 5, 10, 20]) {
      noTable.w.clock = noTable.lane.createdAt + min * MIN;
      noFile.w.clock = fileLane.createdAt + min * MIN;
      expect((await dutyTick(noTable.d)).filter((e) => e.action === "wedged")).toEqual([]);
      expect((await dutyTick(noFile.d)).filter((e) => e.action === "wedged")).toEqual([]);
    }
    expect(wedgedNotices(noTable.lead.received, noTable.lane.key)).toEqual([]);
    expect(wedgedNotices(noFile.lead.received, fileLane.key)).toEqual([]);
    expect(noFile.d.store.lane(fileLane.key)!.lastTranscriptAt).toBeUndefined();
  });

  test("an idle lane with a silent transcript still takes the ordinary ESCALATE path, never WEDGED", async () => {
    const s = setup();
    const lane = await startLane(s.d, "quiet-idle", s.brief, { group: "w1" });
    const pane = s.w.panes.get(lane.paneId)!;
    pane.status = "idle";
    pane.screen = omoScreen("Working (7s • esc to interrupt)");
    transcript(s.d, lane, lane.createdAt);
    s.w.processes = async () => agentTree();
    for (const min of [0, 5, 10, 20, 40]) {
      s.w.clock = lane.createdAt + min * MIN;
      await dutyTick(s.d);
    }
    expect(wedgedNotices(s.lead.received, lane.key)).toEqual([]);
    expect(s.lead.received.some((m) => m.includes(`[ESCALATE ${lane.key}]`))).toBe(true);
  });
});

describe("the wedge alert lifecycle", () => {
  test("one alert per episode, cleared when the transcript moves, then a second alert after silence again", async () => {
    const { w, d, lead, lane } = await frozenLane("wedge-cycle", "Working (7s • esc to interrupt)");
    w.clock = lane.createdAt;
    await dutyTick(d);
    w.clock = lane.createdAt + WEDGE_SILENT_MS;
    expect(await dutyTick(d)).toContainEqual({ lane: lane.key, action: "wedged", detail: expect.any(String) });
    expect(wedgedNotices(lead.received, lane.key)).toHaveLength(1);

    w.clock = lane.createdAt + WEDGE_SILENT_MS + MIN;
    transcript(d, lane, w.clock);
    expect((await dutyTick(d)).filter((e) => e.action === "wedged")).toEqual([]);
    expect(d.store.lane(lane.key)!.wedge?.alertedAt).toBeUndefined();

    w.clock += WEDGE_SILENT_MS;
    expect(await dutyTick(d)).toContainEqual({ lane: lane.key, action: "wedged", detail: expect.any(String) });
    expect(wedgedNotices(lead.received, lane.key)).toHaveLength(2);
    expect(d.store.lane(lane.key)!.log.filter((e) => e.kind === "wedged")).toHaveLength(2);
  });
});
