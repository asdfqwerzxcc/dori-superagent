// A machine lane's shell (r1, r2): the machine names its OS first — `cmd /c ver` is Windows with a PowerShell pane,
// `uname -s` is a POSIX machine with an sh pane — so a sh installed on Windows never decides. The local lane path is
// pinned by the existing suites.
import { describe, expect, test } from "bun:test";
import { createArgv } from "../src/runtime/hc/sessions.ts";
import type { CreateSpec } from "../src/runtime/types.ts";
import type { FakeHc } from "./fake-hc.ts";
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

const CMD_PROBE = ["exec", "--on", MACHINE, "--timeout", "20", "--", "cmd", "/c", "ver"];
const UNAME_PROBE = ["exec", "--on", MACHINE, "--timeout", "20", "--", "uname", "-s"];

const execCalls = (fake: FakeHc): string[][] => fake.calls.filter((a) => a[0] === "exec");

const posix = (fake: FakeHc): void => {
  fake.knobs.execPrograms = ["uname", "sh"];
  fake.knobs.execStdout = (args) => (args.includes("uname") ? "Linux\n" : "");
};

const windowsWithGitBash = (fake: FakeHc, banner = "Microsoft Windows [Version 10.0.26200.7462]\r\n"): void => {
  fake.knobs.execPrograms = ["cmd", "uname", "sh", "powershell"];
  fake.knobs.execStdout = (args) => (args.includes("cmd") ? banner : "MINGW64_NT-10.0-26200\r\n");
};

describe("remote shell detection (r1)", () => {
  test("a POSIX machine is sh: `uname -s` answers after `cmd /c ver` does not", async () => {
    const { fake, rt, logs } = rig();
    posix(fake);
    const ref = await rt.create(remote);
    expect(ref.id).toBe(`${MACHINE}/t1`);
    expect(fake.calls[0]).toEqual(CMD_PROBE);
    expect(fake.calls[1]).toEqual(UNAME_PROBE);
    const run = fake.calls.find((a) => a[0] === "run")!;
    expect(run.slice(0, 3)).toEqual(["run", "--on", MACHINE]);
    expect(run.slice(-3)).toEqual(["env", "DORI_LANE=lane-r", "sh"]);
    expect(run).not.toContain("powershell");
    expect(logs).toContain(`dori: remote shell on ${MACHINE}: sh (uname -s answered "Linux")`);
  });

  test("a Windows machine with a git-bash sh is PowerShell, and uname is never asked", async () => {
    const { fake, rt, logs } = rig();
    windowsWithGitBash(fake);
    const ref = await rt.create(remote);
    expect(ref.id).toBe(`${MACHINE}/t1`);
    expect(execCalls(fake)).toEqual([CMD_PROBE]);
    const run = fake.calls.find((a) => a[0] === "run")!;
    expect(run.slice(-5)).toEqual(["powershell", "-NoProfile", "-NoExit", "-Command", "$env:DORI_LANE='lane-r'"]);
    expect(run).not.toContain("env");
    expect(logs).toContain(
      `dori: remote shell on ${MACHINE}: powershell (cmd /c ver answered "Microsoft Windows [Version 10.0.26200.7462]")`,
    );
  });

  test("a machine that names no OS is refused, naming both probes, and opens nothing", async () => {
    const { fake, rt } = rig();
    fake.knobs.execPrograms = [];
    await expect(rt.create(remote)).rejects.toThrow(/no remote shell on winbox: tried cmd \/c ver .*uname -s/);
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

describe("remote shell cache and evidence (r2)", () => {
  test("one machine is probed once for several terminals opened there, and its evidence is logged once", async () => {
    const { fake, rt, logs } = rig();
    posix(fake);
    await rt.create(remote);
    const asked = execCalls(fake).length;
    expect(asked).toBe(2);
    await rt.create({ ...remote, name: "Lane S" });
    expect(execCalls(fake).length).toBe(asked);
    expect(logs.filter((line) => line.startsWith(`dori: remote shell on ${MACHINE}`)).length).toBe(1);
  });

  test("a failed probe is not cached: the next start asks the machine again", async () => {
    const { fake, rt } = rig();
    fake.knobs.execPrograms = [];
    await expect(rt.create(remote)).rejects.toThrow("no remote shell");
    fake.knobs.execPrograms = ["cmd", "powershell"];
    const ref = await rt.create(remote);
    expect(ref.id).toBe(`${MACHINE}/t1`);
  });

  test("a machine's home is asked once in the shell it runs, and kept as the machine gave it", async () => {
    const { fake, rt } = rig();
    windowsWithGitBash(fake);
    fake.knobs.execStdout = (args) => (args.some((a) => a.includes("USERPROFILE")) ? "C:\\Users\\User\r\n" : "");
    expect(await rt.remoteHome(MACHINE)).toBe("C:\\Users\\User");
    expect(await rt.remoteHome(MACHINE)).toBe("C:\\Users\\User");
    const homes = execCalls(fake).filter((a) => a.some((x) => x.includes("USERPROFILE")));
    expect(homes.length).toBe(1);
  });
});
