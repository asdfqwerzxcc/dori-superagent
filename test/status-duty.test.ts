import { describe, expect, test } from "bun:test";
import { status } from "../src/cli-up.ts";
import { writeSupervisorRecord } from "../src/supervisors.ts";
import { World, href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";
import { NOW, beat, supervisorRecord } from "./supervisor-fixtures.ts";

const roleLine = async (d: ReturnType<World["deps"]>): Promise<string> => {
  const { out } = await captureIo(async () => {
    await status(d);
    return 0;
  });
  const line = out.split("\n").find((l) => l.startsWith("lead="));
  if (line === undefined) throw new Error(`no role line in status output:\n${out}`);
  return line;
};

describe("dori status: the duty column", () => {
  test("no duty agent and a live supervised duty loop: duty=- and duty-loop=supervised(pid=)", async () => {
    const w = new World();
    const d = w.deps();
    beat(d.store.root, "supervisor-heartbeat");
    supervisorRecord(d.store.root, ["duty"]);
    const line = await roleLine(d);
    expect(line).toContain("duty=-");
    expect(line).toContain(`duty-loop=supervised(pid=${process.pid})`);
    expect(line).not.toContain("duty=supervised");
    const { out } = await captureIo(async () => {
      await status(d);
      return 0;
    });
    expect(out).toContain(`SUPERVISED supervisor up pid=${process.pid}`);
    expect(out).toContain(`units=duty:${process.pid}`);
  });

  test("no duty role and no supervisor: `duty=-` stays", async () => {
    const w = new World();
    const d = w.deps();
    expect(await roleLine(d)).toContain("duty=-");
  });

  test("no duty role and a dead duty unit pid: `duty=-` stays", async () => {
    const w = new World();
    const d = w.deps();
    beat(d.store.root, "supervisor-heartbeat");
    writeSupervisorRecord(d.store.root, {
      name: "supervisor",
      pid: process.pid,
      startedAt: NOW - 60_000,
      units: [{ name: "duty", pid: 999_999, at: NOW - 60_000 }],
      at: NOW,
    });
    const line = await roleLine(d);
    expect(line).toContain("duty=-");
    expect(line).not.toContain("duty=supervised");
  });

  test("a recorded duty role keeps its ref, even beside a live supervised unit", async () => {
    const w = new World();
    const d = w.deps();
    w.addPane("w1:p1", "idle");
    d.store.setRole("duty", href("w1:p1"));
    beat(d.store.root, "supervisor-heartbeat");
    supervisorRecord(d.store.root, ["duty"]);
    expect(await roleLine(d)).toContain("duty=w1:p1");
    const { out } = await captureIo(async () => {
      await status(d);
      return 0;
    });
    expect(out).not.toContain("STALE duty=");
  });

  test("a stale duty agent is cleared while its supervised loop stays named", async () => {
    const w = new World();
    const d = w.deps();
    beat(d.store.root, "supervisor-heartbeat");
    supervisorRecord(d.store.root, ["duty"]);
    d.store.setRole("duty", href("w1:p9"));
    const { out } = await captureIo(async () => {
      await status(d);
      return 0;
    });
    expect(out).toContain("STALE duty=w1:p9: pane not found; cleared role");
    expect(out).toContain("duty=-");
    expect(out).toContain(`duty-loop=supervised(pid=${process.pid})`);
  });
});
