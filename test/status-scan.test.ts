import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { status } from "../src/cli-up.ts";
import { startLane } from "../src/lanes.ts";
import { CLOSED_LANE_ROWS, closedReviewLabel, laneStatusLines, planLaneRows } from "../src/status-scan.ts";
import type { Lane } from "../src/store-types.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";
import { laneWorld, tip, wtPath } from "./lane-worktree-setup.ts";

const paneCalls = (w: ReturnType<typeof setup>["w"], verb: string) =>
  w.calls.filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === verb);
const gitArgs = (w: ReturnType<typeof setup>["w"]) =>
  w.calls.filter((c) => c.cmd === "git").map((c) => c.argv.join(" "));

const closeRecord = (d: ReturnType<typeof setup>["d"], key: string, at: number): Lane => {
  const lane = d.store.lane(key)!;
  lane.status = "done";
  lane.lastActivityAt = at;
  d.store.saveLane(lane);
  return lane;
};

describe("dori status reads lanes in one pass", () => {
  test("one pane list for the whole table, and a closed lane costs no pane call at all", async () => {
    const { w, d, brief } = laneWorld();
    const first = await startLane(d, "open-one", brief, { group: "w1" });
    const second = await startLane(d, "open-two", brief, { group: "w1" });
    const shut = await startLane(d, "shut-lane", brief, { group: "w1" });
    closeRecord(d, "shut-lane", d.now());
    expect(w.panes.has(shut.paneId)).toBe(true);
    w.calls.length = 0;

    const { out } = await captureIo(async () => {
      await status(d);
      return 0;
    });

    expect(paneCalls(w, "list")).toHaveLength(1);
    const laneCalls = [...paneCalls(w, "get"), ...paneCalls(w, "process-info")].map((c) => c.argv.join(" "));
    for (const lane of [first, second, shut]) expect(laneCalls.join("\n")).not.toContain(lane.paneId);
    expect(gitArgs(w).filter((a) => a.includes(wtPath(d, "shut-lane")))).toEqual([]);
    expect(out).toContain("shut-lane");
    expect(out).toContain(first.paneId);
    expect(out).toContain(second.paneId);
  });

  test("a run whose lanes are all closed makes no pane, git or herdr call at all", async () => {
    const { w, d, brief } = laneWorld();
    for (const key of ["shut-a", "shut-b", "shut-c"])
      closeRecord(d, (await startLane(d, key, brief, { group: "w1" })).key, d.now());
    w.calls.length = 0;

    const lines = await laneStatusLines(d, d.store.lanes());

    expect(lines.join("\n")).toContain("shut-a");
    expect(w.calls).toEqual([]);
  });

  test("every open lane shares exactly one snapshot: one pane list for six lanes", async () => {
    const { w, d, brief } = laneWorld();
    const keys = ["one", "two", "three", "four", "five", "six"];
    for (const key of keys) await startLane(d, key, brief, { group: "w1" });
    w.calls.length = 0;

    const lines = await laneStatusLines(d, d.store.lanes());

    expect(keys).toHaveLength(6);
    expect(lines.filter((line) => keys.some((key) => line.startsWith(key)))).toHaveLength(6);
    expect(paneCalls(w, "list")).toHaveLength(1);
    expect([...paneCalls(w, "get"), ...paneCalls(w, "process-info")]).toEqual([]);
  });

  test("a live lane keeps its pane, a gone pane is STALE, and a pane outside its worktree is MISMATCH", async () => {
    const { w, d, brief } = laneWorld();
    const live = await startLane(d, "live-lane", brief, { group: "w1" });
    const lost = await startLane(d, "lost-pane", brief, { group: "w1" });
    const wrong = await startLane(d, "wrong-cwd", brief, { group: "w1" });
    w.panes.get(live.paneId)!.cwd = wtPath(d, "live-lane");
    w.panes.get(wrong.paneId)!.cwd = "/shared";
    w.panes.delete(lost.paneId);

    const { out } = await captureIo(async () => {
      await status(d);
      return 0;
    });

    const row = (key: string) => out.split("\n").find((line) => line.startsWith(key))!;
    expect(row("live-lane")).toMatch(/^live-lane\s+\w+\s+herdr\s+\S+\s+review=/);
    expect(out).toContain(`STALE lost-pane=${lost.paneId}: pane not found`);
    expect(out).toContain(`MISMATCH wrong-cwd: pane cwd /shared is not its worktree ${wtPath(d, "wrong-cwd")}`);
  });

  test("closed history is bounded to the newest rows behind one summary line, and --all prints it all", async () => {
    const { d, brief } = laneWorld();
    await startLane(d, "still-open", brief, { group: "w1" });
    const total = CLOSED_LANE_ROWS + 5;
    for (let i = 0; i < total; i += 1) {
      await startLane(d, `shut-${String(i).padStart(2, "0")}`, brief, { group: "w1" });
      closeRecord(d, `shut-${String(i).padStart(2, "0")}`, d.now() + i);
    }

    const bounded = await captureIo(async () => {
      await status(d);
      return 0;
    });
    expect(bounded.out).toContain(`... 5 older closed lanes; dori status --all shows the full list`);
    expect(bounded.out).toContain("shut-34");
    expect(bounded.out).not.toContain("shut-00");

    const full = await captureIo(async () => {
      await status(d, { all: true });
      return 0;
    });
    expect(full.out).not.toContain("older closed lanes");
    expect(full.out).toContain("shut-00");
  });

  test("planLaneRows keeps every open lane and the newest closed ones", () => {
    const lane = (key: string, at: number, status: Lane["status"]): Lane =>
      ({ key, status, lastActivityAt: at }) as unknown as Lane;
    const rows = planLaneRows(
      [lane("a", 1, "working"), lane("b", 9, "done"), lane("c", 5, "dropped"), lane("d", 7, "done")],
      false,
    );
    expect(rows.open.map((l) => l.key)).toEqual(["a"]);
    expect(rows.closed.map((l) => l.key)).toEqual(["b", "d", "c"]);
    expect(rows.hidden).toBe(0);
  });

  test("a closed lane's review column comes from its receipts, with no git call", async () => {
    const { w, d, brief } = laneWorld();
    await startLane(d, "reviewed-shut", brief, { group: "w1" });
    const lane = closeRecord(d, "reviewed-shut", d.now());
    lane.baseSha = "a".repeat(40);
    lane.tipSha = tip;
    d.store.saveLane(lane);
    d.store.saveLaneReceipt({
      lane: "reviewed-shut",
      verdict: "CLEAR",
      base: lane.baseSha,
      tip,
      brief: lane.brief,
      reviewer: "omo-native-gate-reviewer",
      at: 1,
      summary: "",
    });
    w.calls.length = 0;

    expect(closedReviewLabel(d, d.store.lane("reviewed-shut")!)).toBe("reviewed");
    const lines = await laneStatusLines(d, d.store.lanes());
    expect(lines.join("\n")).toContain("review=reviewed");
    expect(w.calls.filter((c) => c.cmd === "git")).toEqual([]);
  });

  test("an unlisted omo-host lane is doubt, not STALE: the host parks a live session and resumes it on probe", async () => {
    const { d, brief } = laneWorld();
    d.store.saveLane({
      key: "parked",
      sessionRef: { runtime: "omo-host", id: "00000000-0000-4000-8000-000000000001" },
      paneId: "00000000-0000-4000-8000-000000000001",
      tabId: "",
      brief,
      cwd: "/w",
      status: "waiting",
      createdAt: 1,
      lastActivityAt: 1,
      nudges: 0,
      log: [],
    });

    const lines = await laneStatusLines(d, d.store.lanes());
    const joined = lines.join("\n");
    expect(joined).toContain("UNVERIFIED parked=omo-host:00000000-0000-4000-8000-000000000001: not listed");
    expect(joined).not.toContain("STALE parked=");
  });

  test("a lane with no recorded tip reads as no receipt, as the gate reports it", async () => {
    const { d, brief } = setup();
    d.store.saveLane({
      key: "bare",
      sessionRef: { runtime: "herdr", id: "w1:p7" },
      paneId: "w1:p7",
      tabId: "",
      brief,
      cwd: "/w",
      status: "done",
      createdAt: 1,
      lastActivityAt: 1,
      nudges: 0,
      log: [],
    });
    expect(closedReviewLabel(d, d.store.lane("bare")!)).toBe("no receipt");
  });

  test("a damaged closed-lane receipt is doubt, not a crash: the table still prints", async () => {
    const { d, brief } = laneWorld();
    const live = await startLane(d, "live-lane", brief, { group: "w1" });
    const lane = closeRecord(d, (await startLane(d, "shut-lane", brief, { group: "w1" })).key, d.now());
    lane.baseSha = "a".repeat(40);
    lane.tipSha = tip;
    d.store.saveLane(lane);
    // A receipt at the closed lane's tip that no JSON reader can parse (an interrupted write, a bad merge).
    writeFileSync(
      join(d.store.root, "receipts", `lane_shut-lane@${tip}.json`),
      '{"lane": "shut-lane", "verdict": "CLE',
    );

    const { out } = await captureIo(async () => {
      await status(d);
      return 0;
    });
    const row = (key: string): string => out.split("\n").find((line) => line.startsWith(key)) ?? "";
    expect(row("shut-lane")).toContain("review=unreadable");
    expect(row("live-lane")).toContain(live.paneId);
  });
});
