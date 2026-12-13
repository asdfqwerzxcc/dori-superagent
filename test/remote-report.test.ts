// A remote lane has no hub CLI: its result waits in <its home>/dori-reports/<key>.md and the duty pass pulls it over hc.

import { describe, expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { parseRemoteReport, remoteReportPath } from "../src/remote-report.ts";
import { ANSWER, READY, REMOTE_ID, reader, remoteLane } from "./remote-report-setup.ts";

describe("a remote lane's report file", () => {
  test("the path is under the lane's own home and the key names the file", () => {
    expect(remoteReportPath("/Users/lane", "fix-login")).toBe("/Users/lane/dori-reports/fix-login.md");
    expect(remoteReportPath("C:\\Users\\lane\\", "fix-login")).toBe("C:\\Users\\lane/dori-reports/fix-login.md");
  });

  test("the header is machine-read and the body is kept as written", () => {
    expect(parseRemoteReport(READY)).toEqual({
      kind: "ready",
      text: ANSWER,
      evidence: ["commit abc123", "docs/x.md"],
    });
    expect(parseRemoteReport("status: waiting\n\nWAITING: CI is red")).toEqual({
      kind: "waiting",
      text: "WAITING: CI is red",
    });
    expect(parseRemoteReport("status: report\n\nstep 1 done")).toEqual({ kind: "report", text: "step 1 done" });
  });

  test("a READY without evidence or body, and a file with no status line, is invalid", () => {
    expect(parseRemoteReport("status: ready\n\nThe answer").kind).toBe("invalid");
    expect(parseRemoteReport("status: ready\nevidence: a\n").kind).toBe("invalid");
    expect(parseRemoteReport("READY\n\nThe answer").kind).toBe("invalid");
  });
});

describe("duty pulls a remote lane's report", () => {
  test("a report file alone records READY on the lane and tells the lead in one line", async () => {
    const { w, d, lead } = await remoteLane();
    w.hc.knobs.execStdout = reader(READY);
    const events = await dutyTick(d);
    expect(events).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    const record = d.store.lane("remote-lane")!;
    expect(record.status).toBe("ready");
    expect(record.final?.text).toBe(ANSWER);
    expect(record.final?.evidence).toEqual(["commit abc123", "docs/x.md"]);
    expect(record.remoteReport?.digest).toBeDefined();
    expect(lead.received.filter((m) => m.startsWith("[READY remote-lane]"))).toHaveLength(1);
  });

  test("the same file is recorded once, however many passes read it", async () => {
    const { w, d, lead } = await remoteLane();
    w.hc.knobs.execStdout = reader(READY);
    await dutyTick(d);
    await dutyTick(d);
    expect(lead.received.filter((m) => m.startsWith("[READY remote-lane]"))).toHaveLength(1);
  });

  test("a report file is a milestone: it is logged once and the lane keeps working", async () => {
    const { w, d } = await remoteLane();
    w.hc.knobs.execStdout = reader("status: report\n\nstep 1 done; see docs/x.md");
    const first = await dutyTick(d);
    expect(first).toContainEqual({ lane: "remote-lane", action: "remote-report" });
    await dutyTick(d);
    const record = d.store.lane("remote-lane")!;
    expect(record.status).toBe("working");
    expect(record.log.filter((e) => e.text === "step 1 done; see docs/x.md")).toHaveLength(1);
  });

  test("an unread message refuses the READY, and the file is picked up once it is read", async () => {
    const { w, d, lane } = await remoteLane();
    const terminal = w.hc.terminals.get(REMOTE_ID)!;
    terminal.status = { state: "working", app: "omo" };
    d.store.enqueue(lane.sessionRef, { at: w.clock, from: "lead", text: "also check the parser" });
    w.hc.knobs.execStdout = reader(READY);
    const refused = await dutyTick(d);
    expect(refused).toContainEqual({
      lane: "remote-lane",
      action: "remote-report-refused",
      detail: expect.any(String),
    });
    expect(d.store.lane("remote-lane")!.status).toBe("working");
    expect(d.store.lane("remote-lane")!.remoteReport).toBeUndefined();
    terminal.status = { state: "idle", app: "omo" };
    const after = await dutyTick(d);
    expect(after).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(d.store.lane("remote-lane")!.status).toBe("ready");
  });

  test("an invalid file is reported to the lead once and changes nothing", async () => {
    const { w, d, lead } = await remoteLane();
    w.hc.knobs.execStdout = reader("READY\n\nThe answer");
    expect(await dutyTick(d)).toContainEqual({
      lane: "remote-lane",
      action: "remote-report-invalid",
      detail: expect.any(String),
    });
    await dutyTick(d);
    expect(lead.received.filter((m) => m.startsWith("[REMOTE remote-lane]"))).toHaveLength(1);
    expect(d.store.lane("remote-lane")!.status).toBe("working");
  });

  test("a ready lane's changed report file is delivered again as an update, in one line", async () => {
    const { w, d, lead } = await remoteLane();
    w.hc.knobs.execStdout = reader(READY);
    await dutyTick(d);
    const REVISED = `status: ready\nevidence: commit def456\n\n${ANSWER}\n\nrevised after the gate blocked`;
    w.hc.knobs.execStdout = reader(REVISED);
    const events = await dutyTick(d);
    expect(events).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    const record = d.store.lane("remote-lane")!;
    expect(record.status).toBe("ready");
    expect(record.final?.evidence).toEqual(["commit def456"]);
    expect(record.final?.text).toContain("revised after the gate blocked");
    expect(record.remoteReport).toBeDefined();
    expect(record.log.some((e) => e.kind === "ready" && e.text.startsWith("(update)"))).toBe(true);
    const updates = lead.received.filter((m) => m.startsWith("[READY remote-lane] (update)"));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain("revised after the gate blocked");
  });

  test("a lane that reported waiting, then READY, then edited its file is picked up again", async () => {
    const { w, d, lead } = await remoteLane();
    w.hc.knobs.execStdout = reader("status: waiting\n\nWAITING: CI is red");
    await dutyTick(d);
    expect(d.store.lane("remote-lane")!.status).toBe("waiting");
    w.hc.knobs.execStdout = reader(READY);
    await dutyTick(d);
    expect(d.store.lane("remote-lane")!.status).toBe("ready");
    w.hc.knobs.execStdout = reader(`${READY}\n\nsecond thought`);
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(d.store.lane("remote-lane")!.final?.text).toContain("second thought");
    expect(lead.received.filter((m) => m.startsWith("[READY remote-lane] (update)"))).toHaveLength(1);
  });

  test("a lost or done lane's report file is never pulled", async () => {
    for (const status of ["lost", "done"] as const) {
      const key = `remote-${status}`;
      const { w, d, lead } = await remoteLane(key);
      w.hc.knobs.execStdout = reader(READY);
      await dutyTick(d);
      const closed = d.store.lane(key)!;
      closed.status = status;
      d.store.saveLane(closed);
      const lines = lead.received.length;
      w.hc.knobs.execStdout = reader(`${READY}\n\nlate edit`);
      const events = await dutyTick(d);
      expect(events.some((e) => e.lane === key && e.action.startsWith("remote-"))).toBe(false);
      expect(d.store.lane(key)!.status).toBe(status);
      expect(d.store.lane(key)!.final?.text).toBe(ANSWER);
      expect(lead.received.slice(lines).filter((m) => m.includes("late edit"))).toHaveLength(0);
    }
  });

  test("an unreachable machine is no report: the lane is untouched and the pass goes on", async () => {
    const { w, d } = await remoteLane();
    w.hc.knobs.execPrograms = [];
    const events = await dutyTick(d);
    expect(events.some((e) => e.lane === "remote-lane" && e.action.startsWith("remote-report-"))).toBe(true);
    expect(d.store.lane("remote-lane")!.status).toBe("working");
    expect(d.store.lane("remote-lane")!.remoteReport).toBeUndefined();
  });
});
