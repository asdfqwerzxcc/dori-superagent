import { describe, expect, test } from "bun:test";
import { up } from "../src/cli-up.ts";
import type { Deps } from "../src/harness.ts";
import { processStartTimeMs } from "../src/process-liveness.ts";
import { writeSupervisorRecord } from "../src/supervisors.ts";
import { World, href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";
import { beat } from "./supervisor-fixtures.ts";

describe("dori up recovery", () => {
  test("a live registered lead with the supervisor down starts it and opens one duty agent", async () => {
    const w = new World();
    w.addPane("w1:p1", "idle");
    const d = w.deps();
    const root = d.store.root;
    d.store.setRole("lead", href("w1:p1"));
    const real: Deps = {
      ...d,
      supervise: async (_home, opts) => {
        beat(root, "supervisor-heartbeat");
        const at = Date.now();
        writeSupervisorRecord(root, {
          name: "supervisor",
          pid: process.ppid,
          startedAt: processStartTimeMs(process.ppid) ?? at,
          units: [],
          at,
        });
        w.superviseCalls.push({ startMissing: opts?.startMissing ?? false, hasLog: opts?.log !== undefined });
        return w.supervised;
      },
    };
    const { out } = await captureIo(async () => {
      await up(real, "/w");
      return 0;
    });
    expect(w.calls.filter((c) => c.cmd === "herdr" && c.argv[0] === "tab" && c.argv[1] === "create")).toHaveLength(1);
    expect(w.calls.filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "run")).toHaveLength(1);
    expect(d.store.roles()).toEqual({ lead: href("w1:p1"), duty: href("w1:p2") });
    // startMissing is the one argument that makes superviseHome call ensureSupervisors; a dead supervisor needs it.
    expect(w.superviseCalls).toEqual([{ startMissing: true, hasLog: true }]);
    expect(out).toBe("UP lead alive; ensuring units only (lead=w1:p1) units=panes");
  });

  test("a revived shell lead with the supervisor down gets one duty agent", async () => {
    const w = new World();
    Object.assign(w.addPane("w1:p1", "shell"), { shellPid: 100, screen: "PS C:\\Users\\USER> " });
    w.tree = [{ pid: 100, exe: "powershell.exe" }];
    const d = w.deps();
    const root = d.store.root;
    d.store.setRole("lead", href("w1:p1"));
    const real: Deps = {
      ...d,
      supervise: async (_home, opts) => {
        beat(root, "supervisor-heartbeat");
        const at = Date.now();
        writeSupervisorRecord(root, {
          name: "supervisor",
          pid: process.ppid,
          startedAt: processStartTimeMs(process.ppid) ?? at,
          units: [],
          at,
        });
        w.superviseCalls.push({ startMissing: opts?.startMissing ?? false, hasLog: opts?.log !== undefined });
        return w.supervised;
      },
    };
    const { out } = await captureIo(async () => {
      await up(real, "/w");
      return 0;
    });
    expect(out).toContain("UP lead revived in w1:p1");
    expect(d.store.roles().lead).toEqual(href("w1:p1"));
    expect(d.store.roles().duty).toBeDefined();
    const dutyRuns = w.calls
      .filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "run")
      .filter((c) => String(c.argv.at(-1)).includes("duty.md"));
    expect(dutyRuns).toHaveLength(1);
  });
});
