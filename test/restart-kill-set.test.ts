import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeEnsureUpRecord, writeSupervisorRecord } from "../src/supervisors.ts";
import { writePluginRecord } from "../src/plugins/state.ts";
import { killSupervisorTree } from "../src/supervisor-run.ts";
import { NOW, homeWithState } from "./supervisor-fixtures.ts";

const recordedTree = () => {
  const home = homeWithState();
  writeSupervisorRecord(home, {
    name: "supervisor",
    pid: 4242,
    startedAt: NOW,
    units: [{ name: "duty", pid: 4343, at: NOW, pane: "w1:p2" }],
    at: NOW,
  });
  writePluginRecord(home, { name: "ensure-up", pid: 4444, startedAt: NOW, at: NOW });
  writeEnsureUpRecord(home, { pid: 4545, startedAt: NOW, at: NOW });
  return home;
};

describe("restart kill-set scope", () => {
  test("the restart kill set never contains a lead or duty-agent ref", async () => {
    const home = recordedTree();
    writeFileSync(join(home, "roles.json"), JSON.stringify({ lead: "hc:t1", duty: "hc:t2" }));
    const killed: number[] = [];
    await killSupervisorTree(home, {
      alive: () => true,
      kill: (pid) => {
        killed.push(pid);
        return true;
      },
    });
    expect(killed).toEqual([4242, 4343, 4444, 4545]);
    expect(killed).not.toContain(1);
    expect(killed).not.toContain(2);
  });
});
