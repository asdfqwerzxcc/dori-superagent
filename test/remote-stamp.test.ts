// A lane on another machine has no local checkout to stamp: its file evidence is read there over hc, and a pane the hub
// cannot read is doubt, never a stall.

import { describe, expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { WORKING_STALE_MS } from "../src/lane-watch.ts";
import { startLane } from "../src/lanes.ts";
import { clearRemoteFileCache, remoteCheckoutStamp } from "../src/remote-fs.ts";
import { setup } from "./harness-setup.ts";

const MACHINE = "macbox";
const HOME = "/Users/lane";
const REMOTE_ID = `${MACHINE}/t1`;

/** What `hc exec --on macbox` prints: the home probe, the file stamp, and no report file. */
const reader =
  (stamp: () => string) =>
  (args: readonly string[]): string | undefined => {
    const joined = args.join(" ");
    if (joined.includes('printf %s "$HOME"')) return HOME;
    if (joined.includes("xargs -0 stat")) return stamp();
    return "";
  };

async function remoteLane() {
  const s = setup();
  const lane = await startLane(s.d, "remote-lane", s.brief, { cwd: `${HOME}/work`, machine: MACHINE });
  const terminal = s.w.hc.terminals.get(REMOTE_ID)!;
  terminal.status = { state: "working", app: "omo" };
  terminal.screen = "## Progress\n reading the fixture";
  clearRemoteFileCache();
  return { ...s, lane };
}

describe("the checkout stamp of a lane on another machine", () => {
  test("is read there as file count and newest mtime, and reused for a moment", async () => {
    const { w, d } = await remoteLane();
    let walks = 0;
    w.hc.knobs.execStdout = reader(() => {
      walks += 1;
      return "12:1760000000000";
    });
    expect(await remoteCheckoutStamp(d, MACHINE, `${HOME}/work`, w.clock)).toBe("12:1760000000000");
    expect(await remoteCheckoutStamp(d, MACHINE, `${HOME}/work`, w.clock + 1000)).toBe("12:1760000000000");
    expect(walks).toBe(1);
    expect(await remoteCheckoutStamp(d, MACHINE, `${HOME}/work`, w.clock + 60_000)).toBe("12:1760000000000");
    expect(walks).toBe(2);
  });

  test("an unparseable or failed answer is no evidence", async () => {
    const { w, d } = await remoteLane();
    w.hc.knobs.execStdout = reader(() => "");
    expect(await remoteCheckoutStamp(d, MACHINE, `${HOME}/work`, w.clock)).toBeUndefined();
    clearRemoteFileCache();
    w.hc.knobs.execPrograms = [];
    expect(await remoteCheckoutStamp(d, MACHINE, `${HOME}/work`, w.clock)).toBeUndefined();
  });
});

describe("duty on a remote lane whose screen is still", () => {
  test("a file written on that machine keeps it working", async () => {
    const { w, d, lane } = await remoteLane();
    let stamp = "12:1760000000000";
    w.hc.knobs.execStdout = reader(() => stamp);
    w.clock = lane.createdAt;
    await dutyTick(d);
    stamp = "13:1760000300000";
    w.clock = lane.createdAt + 6 * 60_000;
    clearRemoteFileCache();
    await dutyTick(d);
    expect(d.store.lane("remote-lane")!.status).toBe("working");
    expect(d.store.lane("remote-lane")!.watch?.files).toBe("13:1760000300000");
  });

  test("no file change and no output for five minutes demotes it, as a local lane would be", async () => {
    const { w, d, lane } = await remoteLane();
    w.hc.knobs.execStdout = reader(() => "12:1760000000000");
    w.clock = lane.createdAt;
    await dutyTick(d);
    w.clock = lane.createdAt + WORKING_STALE_MS;
    clearRemoteFileCache();
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "demoted", detail: expect.any(String) });
    expect(d.store.lane("remote-lane")!.status).toBe("waiting");
  });

  test("a still file stamp under an unreadable pane is no progress: the lane is not demoted but the lead hears BLIND once", async () => {
    const { w, d, lane, lead } = await remoteLane();
    w.hc.knobs.execStdout = reader(() => "12:1760000000000");
    w.hc.knobs.readError = "unavailable";
    w.clock = lane.createdAt;
    await dutyTick(d);
    w.clock = lane.createdAt + WORKING_STALE_MS;
    clearRemoteFileCache();
    expect(await dutyTick(d)).toEqual([]);
    expect(d.store.lane("remote-lane")!.status).toBe("working");
    const blind = lead.received.filter((m) => m.startsWith("[BLIND remote-lane]"));
    expect(blind).toHaveLength(1);
    expect(blind[0]).toContain("no moving file evidence");
    w.clock = lane.createdAt + 3 * WORKING_STALE_MS;
    clearRemoteFileCache();
    await dutyTick(d);
    expect(lead.received.filter((m) => m.startsWith("[BLIND remote-lane]"))).toHaveLength(1);
  });

  test("a pane the hub cannot read is not demoted while the file stamp still moves", async () => {
    const { w, d, lane, lead } = await remoteLane();
    let stamp = "12:1760000000000";
    w.hc.knobs.execStdout = reader(() => stamp);
    w.hc.knobs.readError = "unavailable";
    w.clock = lane.createdAt;
    await dutyTick(d);
    stamp = "14:1760001200000";
    w.clock = lane.createdAt + WORKING_STALE_MS;
    clearRemoteFileCache();
    expect(await dutyTick(d)).toEqual([]);
    expect(d.store.lane("remote-lane")!.status).toBe("working");
    expect(d.store.lane("remote-lane")!.watch?.files).toBe("14:1760001200000");
    expect(lead.received.filter((m) => m.startsWith("[BLIND remote-lane]"))).toEqual([]);
  });

  test("a lane blind for the whole stale window tells the lead once instead of sitting silently", async () => {
    const { w, d, lane, lead } = await remoteLane();
    w.hc.knobs.execStdout = reader(() => "");
    w.hc.knobs.readError = "unavailable";
    w.clock = lane.createdAt;
    await dutyTick(d);
    expect(lead.received.filter((m) => m.startsWith("[BLIND remote-lane]"))).toEqual([]);
    w.clock = lane.createdAt + WORKING_STALE_MS;
    clearRemoteFileCache();
    await dutyTick(d);
    const blind = lead.received.filter((m) => m.startsWith("[BLIND remote-lane]"));
    expect(blind).toHaveLength(1);
    expect(blind[0]).toContain("no moving file evidence");
    expect(d.store.lane("remote-lane")!.status).toBe("working");
    w.clock = lane.createdAt + 3 * WORKING_STALE_MS;
    clearRemoteFileCache();
    await dutyTick(d);
    expect(lead.received.filter((m) => m.startsWith("[BLIND remote-lane]"))).toHaveLength(1);
  });
});
