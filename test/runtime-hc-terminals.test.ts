import { describe, expect, test } from "bun:test";
import { terminal } from "./fake-hc.ts";
import { rig } from "./hc-rig.ts";

describe("terminals", () => {
  test("lists finished terminals too, each with the pid and creation time its get reports", async () => {
    const { rt } = rig({
      t1: terminal({ pid: 501, created_ms: 7_000 }),
      t9: terminal({ state: "finished", pid: 902, created_ms: 5_000, reason: "killed", name: "lane-k" }),
    });
    expect(await rt.terminals()).toEqual([
      { id: "t1", state: "live", pid: 501, createdAt: 7_000 },
      { id: "t9", state: "finished", pid: 902, createdAt: 5_000, reason: "killed", name: "lane-k" },
    ]);
  });

  test("another machine's terminal is not this core's to read", async () => {
    const { fake, rt } = rig({ "box/t1": terminal({ pid: 5 }) });
    expect(await rt.terminals()).toEqual([]);
    expect(fake.calls).toEqual([["ls", "--all"]]);
  });

  test("a get that fails leaves the terminal listed without a pid", async () => {
    const { fake, rt } = rig({ t1: terminal({ pid: 501 }) });
    fake.knobs.getError = "unavailable";
    expect(await rt.terminals()).toEqual([{ id: "t1", state: "live" }]);
  });
});
