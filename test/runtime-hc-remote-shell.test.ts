// A machine lane's shell (r1, r2): asked of the machine before `hc run --on`, `sh` where it exists, PowerShell on
// Windows, a refusal naming both probes otherwise. The local lane path is pinned by the existing suites.
import { describe, expect, test } from "bun:test";
import { createArgv } from "../src/runtime/hc/sessions.ts";
import type { CreateSpec } from "../src/runtime/types.ts";
import { rig } from "./hc-rig.ts";

const MACHINE = "winbox";
const remote: CreateSpec = {
  name: "Lane R",
  cwd: "~",
  env: { DORI_LANE: "lane-r" },
  role: "lane",
  container: "tab",
  group: "g1",
  machine: MACHINE,
};

describe("remote shell detection (r1)", () => {
  test("a machine with sh keeps the POSIX env argv, as the v1 --on contract had it", async () => {
    const { fake, rt } = rig();
    const ref = await rt.create(remote);
    expect(ref.id).toBe(`${MACHINE}/t1`);
    expect(fake.calls[0]).toEqual(["exec", "--on", MACHINE, "--timeout", "20", "--", "sh", "-c", "true"]);
    const run = fake.calls.find((a) => a[0] === "run")!;
    expect(run.slice(0, 3)).toEqual(["run", "--on", MACHINE]);
    expect(run.slice(-3)).toEqual(["env", "DORI_LANE=lane-r", "sh"]);
    expect(run).not.toContain("powershell");
  });

  test("a Windows machine (no sh) gets PowerShell with the env set", async () => {
    const { fake, rt } = rig();
    fake.knobs.execPrograms = ["powershell"];
    const ref = await rt.create(remote);
    expect(ref.id).toBe(`${MACHINE}/t1`);
    expect(fake.calls[0]).toEqual(["exec", "--on", MACHINE, "--timeout", "20", "--", "sh", "-c", "true"]);
    expect(fake.calls[1]).toEqual([
      "exec",
      "--on",
      MACHINE,
      "--timeout",
      "20",
      "--",
      "powershell",
      "-NoProfile",
      "-Command",
      "exit 0",
    ]);
    const run = fake.calls.find((a) => a[0] === "run")!;
    expect(run.slice(-5)).toEqual(["powershell", "-NoProfile", "-NoExit", "-Command", "$env:DORI_LANE='lane-r'"]);
    expect(run).not.toContain("env");
  });

  test("a machine with neither shell is refused, naming both probes, and opens nothing", async () => {
    const { fake, rt } = rig();
    fake.knobs.execPrograms = [];
    await expect(rt.create(remote)).rejects.toThrow(/no remote shell on winbox: tried sh -c true .*powershell/);
    expect(fake.calls.some((a) => a[0] === "run")).toBe(false);
    expect(fake.terminals.size).toBe(0);
  });

  test("a local lane never probes and keeps the hub's own shell", async () => {
    const { fake, rt } = rig({}, { SHELL: "/bin/zsh" });
    const { machine: _machine, ...local } = remote;
    await rt.create(local);
    expect(fake.calls.some((a) => a[0] === "exec")).toBe(false);
    expect(fake.calls.find((a) => a[0] === "run")!.at(-1)).toBe("/bin/zsh");
  });

  test("a remote lane's `~` cwd is left to hc, which expands no tilde on a Windows machine", async () => {
    expect(createArgv({ ...remote, cwd: "~" }, "sh", undefined, "linux")).not.toContain("--cwd");
    expect(createArgv({ ...remote, cwd: "/Users/t/w" }, "sh", undefined, "linux")).toContain("--cwd");
    const local: CreateSpec = { name: "Lane L", cwd: "~", env: {}, role: "lane", container: "tab" };
    expect(createArgv(local, "sh", undefined, "linux")).toContain("~");
  });
});

describe("remote shell cache (r2)", () => {
  test("one machine is probed once for several terminals opened there", async () => {
    const { fake, rt } = rig();
    await rt.create(remote);
    await rt.create({ ...remote, name: "Lane S" });
    expect(fake.calls.filter((a) => a[0] === "exec").length).toBe(1);
  });

  test("a failed probe is not cached: the next start asks the machine again", async () => {
    const { fake, rt } = rig();
    fake.knobs.execPrograms = [];
    await expect(rt.create(remote)).rejects.toThrow("no remote shell");
    fake.knobs.execPrograms = ["powershell"];
    const ref = await rt.create(remote);
    expect(ref.id).toBe(`${MACHINE}/t1`);
  });
});
