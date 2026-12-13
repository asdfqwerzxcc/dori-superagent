// A recorded report file is deleted on its machine, but only while it still names the version the hub recorded.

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
    expect(files.state.file).toBeUndefined();
    expect(d.store.lane("remote-lane")!.log.some((e) => e.text.includes("not removed"))).toBe(false);
  });

  test("a report rewritten between the read and the removal is left for the next pass", async () => {
    const { w, d } = await remoteLane();
    const files = remoteFile(READY);
    const rewritten = `${READY}\n\nrewritten during the removal`;
    w.hc.knobs.execStdout = (args) => {
      if (args.join(" ").includes("sha256sum")) files.state.file = rewritten;
      return files.exec(args);
    };
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(files.state.file).toBe(rewritten);
    expect(d.store.lane("remote-lane")!.log.some((e) => e.text.includes("changed after it was recorded"))).toBe(true);
    w.hc.knobs.execStdout = files.exec;
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(d.store.lane("remote-lane")!.final?.text).toContain("rewritten during the removal");
    expect(files.state.file).toBeUndefined();
  });

  test("a machine without a hash tool removes only after the hub re-reads and matches the digest", async () => {
    const { w, d } = await remoteLane();
    const files = remoteFile(READY);
    w.hc.knobs.execStdout = (args) => {
      if (args.join(" ").includes("sha256sum")) return "NOHASH";
      return files.exec(args);
    };
    await dutyTick(d);
    expect(files.state.file).toBeUndefined();
    expect(d.store.lane("remote-lane")!.log.some((e) => e.text.includes("not removed"))).toBe(false);
  });

  test("a removal that fails keeps the record and logs one warning line", async () => {
    const { w, d, lead } = await remoteLane();
    w.hc.knobs.execStdout = (args) => {
      const joined = args.join(" ");
      if (joined.includes('printf %s "$HOME"')) return HOME;
      if (joined.includes("sha256sum") || joined.includes("rm -f")) throw new Error("connection reset");
      if (joined.includes(`${HOME}/dori-reports/`)) return Buffer.from(READY).toString("base64");
      return "";
    };
    const events = await dutyTick(d);
    expect(events).toContainEqual({ lane: "remote-lane", action: "remote-ready" });
    expect(events).toContainEqual({ lane: "remote-lane", action: "remote-report-kept", detail: expect.any(String) });
    const record = d.store.lane("remote-lane")!;
    expect(record.status).toBe("ready");
    expect(record.remoteReport).toBeDefined();
    expect(record.log.filter((e) => e.text.includes("not removed"))).toHaveLength(1);
    expect(lead.received.filter((m) => m.startsWith("[READY remote-lane]"))).toHaveLength(1);
  });

  test("done removes a report file the lane still has", async () => {
    const { w, d } = await remoteLane();
    const files = remoteFile(READY);
    w.hc.knobs.execStdout = files.exec;
    await dutyTick(d);
    files.state.file = READY;
    await done(d, "remote-lane", { drop: "superseded" });
    expect(files.state.file).toBeUndefined();
    expect(d.store.lane("remote-lane")!.status).toBe("dropped");
  });
});
