// A recorded report file is deleted on its machine by renaming it aside first, so a rewrite can never be deleted.

import { describe, expect, test } from "bun:test";
import { dutyTick } from "../src/duty.ts";
import { done } from "../src/lanes.ts";
import { HOME, READY, remoteFile, remoteLane } from "./remote-report-setup.ts";

describe("duty removes a recorded report file", () => {
  test("a recorded report file is removed from the machine", async () => {
    const { w, d } = await remoteLane();
    const files = remoteFile(READY);
    w.hc.knobs.execStdout = files.exec;
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(d.store.lane("remote-lane")!.status).toBe("ready");
    expect(files.state).toMatchObject({ file: undefined, consumed: undefined, deletes: 1 });
    expect(d.store.lane("remote-lane")!.log.some((e) => e.text.includes("not removed"))).toBe(false);
  });

  test("a report rewritten while the recorded copy is deleted is not touched", async () => {
    const { w, d } = await remoteLane();
    const rewritten = `${READY}\n\nrewritten during the removal`;
    let rewrites = 0;
    const rewriteOnce = (state: { file: string | undefined }) => {
      if (rewrites++ === 0) state.file = rewritten;
    };
    const files = remoteFile(READY, {
      rewriteDuringHash: rewriteOnce,
      rewriteAfterRename: rewriteOnce,
    });
    w.hc.knobs.execStdout = files.exec;
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(files.state).toMatchObject({ file: rewritten, consumed: undefined, deletes: 1 });
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(d.store.lane("remote-lane")!.final?.text).toContain("rewritten during the removal");
    expect(files.state).toMatchObject({ file: undefined, deletes: 2 });
  });

  test("a mismatched copy is restored byte-identical when no newer report exists", async () => {
    const { w, d } = await remoteLane();
    const rewritten = `${READY}\n\nrewritten before the rename`;
    const files = remoteFile(READY, {
      rewriteBeforeRename: (state) => {
        state.file = rewritten;
      },
    });
    w.hc.knobs.execStdout = files.exec;
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(files.state).toMatchObject({ file: rewritten, consumed: undefined, deletes: 0 });
    expect(d.store.lane("remote-lane")!.log.some((e) => e.text.includes("changed after it was recorded"))).toBe(true);
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(d.store.lane("remote-lane")!.final?.text).toContain("rewritten before the rename");
  });

  test("a machine without a hash tool keeps the file and makes no delete call", async () => {
    const { w, d } = await remoteLane();
    const files = remoteFile(READY, { noHash: true });
    w.hc.knobs.execStdout = files.exec;
    await dutyTick(d);
    expect(files.state).toMatchObject({ file: READY, consumed: undefined, deletes: 0 });
    expect(d.store.lane("remote-lane")!.final?.text).toBe(READY.split("\n\n")[1]);
    expect(d.store.lane("remote-lane")!.log.filter((e) => e.text.includes("no sha256 tool"))).toHaveLength(1);
  });

  test("a leftover consumed copy with no report is restored and recorded on the next collect", async () => {
    const { w, d } = await remoteLane();
    const files = remoteFile();
    files.state.consumed = READY;
    w.hc.knobs.execStdout = files.exec;
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(d.store.lane("remote-lane")!.final?.text).toContain("r1 served");
    expect(files.state).toMatchObject({ file: undefined, consumed: undefined, deletes: 1 });
  });

  test("a removal that fails keeps the record and logs one warning line", async () => {
    const { w, d, lead } = await remoteLane();
    const files = remoteFile(READY);
    w.hc.knobs.execStdout = (args) => {
      const joined = args.join(" ");
      if (joined.includes('printf %s "$HOME"')) return HOME;
      if (joined.includes("sha256sum")) throw new Error("connection reset");
      return files.exec(args);
    };
    const events = await dutyTick(d);
    expect(events).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(events).toContainEqual({ lane: "remote-lane", action: "remote-report-kept", detail: expect.any(String) });
    expect(files.state).toMatchObject({ file: READY, consumed: undefined, deletes: 0 });
    const record = d.store.lane("remote-lane")!;
    expect(record.status).toBe("ready");
    expect(record.log.filter((e) => e.text.includes("not removed"))).toHaveLength(1);
    expect(lead.received.filter((m) => m.startsWith("[READY remote-lane]"))).toHaveLength(1);
  });

  test("done removes the report and a stranded copy at close", async () => {
    const { w, d } = await remoteLane();
    const files = remoteFile(READY);
    w.hc.knobs.execStdout = files.exec;
    await dutyTick(d);
    files.state.file = READY;
    files.state.consumed = "stranded";
    await done(d, "remote-lane", { drop: "superseded" });
    expect(files.state).toMatchObject({ file: undefined, consumed: undefined });
    expect(d.store.lane("remote-lane")!.status).toBe("dropped");
  });
});
