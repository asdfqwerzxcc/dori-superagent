import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { up } from "../src/cli-up.ts";
import { readLeadSession, writeLeadSession } from "../src/lead-session.ts";
import { projectDirName } from "../src/lead-swap-target.ts";
import { processStartTimeMs } from "../src/process-liveness.ts";
import { writeSupervisorRecord } from "../src/supervisors.ts";
import { World, href } from "./fake.ts";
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

const dutyRuns = (w: World): string[] =>
  w.calls
    .filter((c) => c.cmd === "herdr" && c.argv[0] === "pane" && c.argv[1] === "run")
    .map((c) => String(c.argv.at(-1)))
    .filter((command) => command.includes("duty.md"));

describe("retire-old duty kickoff", () => {
  test("retire-old live omits the retired transcript from the duty kickoff", async () => {
    const w = new World();
    const d = w.deps();
    supervised(d);
    w.addPane("w1:p1", "idle");
    const root = join(d.store.root, "sessions");
    const retired = join(root, projectDirName("/w"), "old.jsonl");
    mkdirSync(join(root, projectDirName("/w")), { recursive: true });
    writeFileSync(retired, '{"type":"session"}\\n');
    d.store.setRole("lead", href("w1:p1"));
    writeLeadSession(d.store.root, href("w1:p1"), retired);
    const previous = process.env["DORI_OMO_SESSIONS"];
    process.env["DORI_OMO_SESSIONS"] = root;
    try {
      await captureIo(async () => {
        await up(d, "/w", true);
        return 0;
      });
    } finally {
      if (previous === undefined) delete process.env["DORI_OMO_SESSIONS"];
      else process.env["DORI_OMO_SESSIONS"] = previous;
    }
    expect(readLeadSession(d.store.root)).toBeUndefined();
    const duty = dutyRuns(w)[0] ?? "";
    expect(duty).toContain("lead=w1:p2");
    expect(duty).not.toContain("lead-session=");
    expect(duty).not.toContain(retired);
  });
});
