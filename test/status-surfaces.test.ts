import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { status } from "../src/cli-up.ts";
import { writeLeadSession } from "../src/lead-session.ts";
import { markDutyStarting } from "../src/duty-starting.ts";
import { markLeadRestartBusy } from "../src/lead-restart-busy.ts";
import { markLeadStarting } from "../src/lead-starting.ts";
import { processStartTimeMs } from "../src/process-liveness.ts";
import { cliOutsideInstalled, writeSupervisorRecord } from "../src/supervisors.ts";
import { World, href } from "./fake.ts";
import { terminal } from "./fake-hc.ts";
import { captureIo } from "./inbox-setup.ts";
import { beat } from "./supervisor-fixtures.ts";

const run = (d: ReturnType<World["deps"]>) =>
  captureIo(async () => {
    await status(d);
    return 0;
  });

function supervisorWith(
  d: ReturnType<World["deps"]>,
  units: { name: string; pid: number; fallback?: string }[],
  panesUnavailable?: string,
): void {
  const root = d.store.root;
  beat(root, "supervisor-heartbeat");
  const at = Date.now();
  writeSupervisorRecord(root, {
    name: "supervisor",
    pid: process.pid,
    startedAt: processStartTimeMs(process.pid) ?? at,
    units: units.map((u) => ({ ...u, at })),
    ...(panesUnavailable === undefined ? {} : { panesUnavailable }),
    at,
  });
}

describe("dori status surfaces the supervisor's placement facts", () => {
  test("the UNITS line carries panes_unavailable and each unit's fallback reason", async () => {
    const w = new World();
    const d = w.deps();
    supervisorWith(
      d,
      [
        { name: "discord-gateway", pid: process.pid },
        { name: "duty", pid: process.pid, fallback: "no duty process appeared DORI_DISCORD_TOKEN=secret-value" },
        { name: "loop", pid: process.pid },
      ],
      "runtime=hc app not installed",
    );
    const { out } = await run(d);
    const units = out.split("\n").find((line) => line.startsWith("UNITS "));
    expect(units).toBeDefined();
    expect(units).toContain("panes_unavailable=runtime=hc app not installed");
    expect(units).toContain("fallback=duty:no duty process appeared DORI_DISCORD_TOKEN=<redacted>");
    expect(units).not.toContain("secret-value");
  });

  test("a cli run outside the installed checkout is named once in the supervisor warning", () => {
    const installed = join("C:", "Users", "USER", ".dori", "src", "src", "cli.ts");
    expect(cliOutsideInstalled(installed, installed)).toBeUndefined();
    const warning = cliOutsideInstalled(join("W:", "lane", "src", "cli.ts"), installed);
    expect(warning).toContain("SUPERVISED warning cli_not_installed");
    expect(warning).toContain("installed=");
  });
});

describe("dori status reconciles stale roles", () => {
  test("a gone lead role rebinds to the live pane the session pointer names", async () => {
    const w = new World();
    const d = w.deps();
    w.addPane("w1:p2", "idle");
    d.store.setRole("lead", href("w1:p1"));
    writeLeadSession(d.store.root, href("w1:p2"), join(d.store.root, "lead.jsonl"));
    const { out } = await run(d);
    expect(out).toContain("STALE lead=w1:p1: pane not found; rebound to w1:p2");
    expect(d.store.roles().lead).toEqual(href("w1:p2"));
    expect(out).toContain("lead=w1:p2 ");
  });

  test("a gone duty role is cleared so the next up opens exactly one", async () => {
    const w = new World();
    const d = w.deps();
    w.addPane("w1:p1", "idle");
    d.store.setRole("lead", href("w1:p1"));
    d.store.setRole("duty", href("w1:p9"));
    const { out } = await run(d);
    expect(out).toContain("STALE duty=w1:p9: pane not found; cleared role");
    expect(d.store.roles()).toEqual({ lead: href("w1:p1") });
    expect(out).toContain("duty=- ");
  });

  test("an hc lead whose TUI exited is stale and cleared", async () => {
    const w = new World();
    const d = w.deps({ runtime: "hc" });
    w.hc.terminals.set("t1", terminal({ pid: 900, status: { state: "idle", app: "omo" } }));
    w.tree = [{ pid: 900, exe: "powershell.exe" }];
    d.store.setRole("lead", { runtime: "hc", id: "t1" });
    const { out } = await run(d);
    expect(out).toContain("STALE lead=hc:t1: pane has no agent (shell/exited); cleared role");
    expect(d.store.roles().lead).toBeUndefined();
  });

  test("a home with no supervisor record prints no UNITS line", async () => {
    const w = new World();
    const d = w.deps();
    const { out } = await run(d);
    expect(out).not.toContain("UNITS ");
  });

  describe("status during a legitimate start or restart window", () => {
    test("a lead that is still starting is not cleared", async () => {
      const w = new World();
      const d = w.deps();
      w.addPane("w1:p1", "shell");
      d.store.setRole("lead", href("w1:p1"));
      markLeadStarting(d.store.root);
      const { out } = await run(d);
      expect(out).not.toContain("STALE lead=");
      expect(d.store.roles().lead).toEqual(href("w1:p1"));
    });

    test("a lead restart window keeps the role", async () => {
      const w = new World();
      const d = w.deps();
      w.addPane("w1:p1", "shell");
      d.store.setRole("lead", href("w1:p1"));
      markLeadRestartBusy(d.store.root, "w1:p1");
      const { out } = await run(d);
      expect(out).not.toContain("STALE lead=");
      expect(d.store.roles().lead).toEqual(href("w1:p1"));
    });

    test("a freshly opened duty role has its own start grace", async () => {
      const w = new World();
      const d = w.deps();
      w.addPane("w1:p3", "shell");
      d.store.setRole("duty", href("w1:p3"));
      markDutyStarting(d.store.root);
      const { out } = await run(d);
      expect(out).not.toContain("STALE duty=");
      expect(d.store.roles().duty).toEqual(href("w1:p3"));
    });
  });
});
