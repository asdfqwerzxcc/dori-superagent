// A remote lane has no hub CLI: its result waits in <its home>/dori-reports/<key>.md and the duty pass pulls it over hc.

import { describe, expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { startLane } from "../src/lanes.ts";
import { clearRemoteFileCache } from "../src/remote-fs.ts";
import { parseRemoteReport, remoteReportPath } from "../src/remote-report.ts";
import { setup } from "./harness-setup.ts";

const MACHINE = "macbox";
const HOME = "/Users/lane";
const REMOTE_ID = `${MACHINE}/t1`;
const ANSWER = "The answer.\nr1 served\nr2 unmet: no key";
const READY = `status: ready\nevidence: commit abc123\nevidence: docs/x.md\n\n${ANSWER}`;

/** What `hc exec --on macbox` prints: the home probe, the report file, and nothing for the checkout stamp. */
function reader(file: string | undefined) {
  return (args: readonly string[]): string | undefined => {
    const joined = args.join(" ");
    if (joined.includes('printf %s "$HOME"')) return HOME;
    if (joined.includes(`${HOME}/dori-reports/`))
      return file === undefined ? undefined : Buffer.from(file).toString("base64");
    return "";
  };
}

async function remoteLane(key = "remote-lane") {
  const s = setup();
  const lane = await startLane(s.d, key, s.brief, { cwd: `${HOME}/work`, machine: MACHINE });
  const terminal = s.w.hc.terminals.get(REMOTE_ID)!;
  terminal.status = { state: "working", app: "omo" };
  terminal.screen = "## Progress\n reading the fixture";
  clearRemoteFileCache();
  return { ...s, lane };
}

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

  test("an unreachable machine is no report: the lane is untouched and the pass goes on", async () => {
    const { w, d } = await remoteLane();
    w.hc.knobs.execPrograms = [];
    const events = await dutyTick(d);
    expect(events.some((e) => e.lane === "remote-lane" && e.action.startsWith("remote-report-"))).toBe(true);
    expect(d.store.lane("remote-lane")!.status).toBe("working");
    expect(d.store.lane("remote-lane")!.remoteReport).toBeUndefined();
  });
});
