// A machine lane's kickoff line and recorded cwd (r4): PowerShell rules for a Windows machine, the POSIX form for `sh`,
// and that machine's own absolute home as the lane cwd. The local lane path is pinned by the existing suites.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { startLane } from "../src/lanes.ts";
import { setup } from "./harness-setup.ts";

const MACHINE = "winbox";
const POSIX_MACHINE = "macbox";

const withApostrophe = (brief: string): void => {
  writeFileSync(brief, "Fix the flaky login test.\nDon't break it.\nPlacement: none\n");
};

const sentKickoff = (w: ReturnType<typeof setup>["w"], id: string): string =>
  w.hc.sent.find((x) => x.id === id)?.text ?? "";

const windowsMachine = (s: ReturnType<typeof setup>, home = "C:\\Users\\User\r\n"): void => {
  s.w.hc.knobs.execPrograms = ["cmd", "powershell"];
  s.w.hc.knobs.execStdout = (args) => (args.some((a) => a.includes("USERPROFILE")) ? home : "");
};

const posixMachine = (s: ReturnType<typeof setup>, home = "/Users/tester\r\n"): void => {
  s.w.hc.knobs.execPrograms = ["uname", "sh"];
  s.w.hc.knobs.execStdout = (args) => (args.some((a) => a.includes("$HOME")) ? home : "");
};

describe("machine lane kickoff quoting (r4)", () => {
  test("a Windows machine gets `& 'omo'` and one line, with its lines rejoined in the pane", async () => {
    const s = setup();
    windowsMachine(s);
    withApostrophe(s.brief);
    const lane = await startLane(s.d, "win-lane", s.brief, { machine: MACHINE });
    const kickoff = sentKickoff(s.w, lane.sessionRef.id);
    expect(kickoff.startsWith("& 'omo' (@('Read your brief below and execute it. Your lane key is win-lane.'")).toBe(
      true,
    );
    expect(kickoff).toContain("'Don''t break it.'");
    expect(kickoff).toContain(") -join [char]10)");
    expect(kickoff).not.toContain("'\\''");
    expect(kickoff).not.toContain("\n");
  });

  test("an sh machine keeps the POSIX kickoff form, apostrophe escape and lines included", async () => {
    const s = setup();
    posixMachine(s);
    withApostrophe(s.brief);
    const lane = await startLane(s.d, "sh-lane", s.brief, { machine: POSIX_MACHINE });
    const kickoff = sentKickoff(s.w, lane.sessionRef.id);
    expect(kickoff.startsWith("omo 'Read your brief below and execute it. Your lane key is sh-lane.")).toBe(true);
    expect(kickoff).toContain("Don'\\''t break it.");
    expect(kickoff).toContain("\n");
  });
});

describe("machine lane recorded cwd (r4)", () => {
  test("records the Windows machine's own home and passes it to --cwd instead of a tilde", async () => {
    const s = setup();
    windowsMachine(s);
    const lane = await startLane(s.d, "win-home", s.brief, { machine: MACHINE });
    expect(lane.cwd).toBe("C:\\Users\\User");
    const run = s.w.hc.calls.find((a) => a[0] === "run")!;
    expect(run[run.indexOf("--cwd") + 1]).toBe("C:\\Users\\User");
    expect(run).not.toContain("~");
  });

  test("records a POSIX machine's $HOME as the lane cwd", async () => {
    const s = setup();
    posixMachine(s);
    const lane = await startLane(s.d, "sh-home", s.brief, { machine: POSIX_MACHINE });
    expect(lane.cwd).toBe("/Users/tester");
    expect(s.d.store.lane("sh-home")?.cwd).toBe("/Users/tester");
  });

  test("a machine that answers no absolute home refuses the start and opens nothing", async () => {
    const s = setup();
    windowsMachine(s, "");
    await expect(startLane(s.d, "no-home", s.brief, { machine: MACHINE })).rejects.toThrow(
      /no remote home on winbox: powershell answered/,
    );
    expect(s.w.hc.calls.some((a) => a[0] === "run")).toBe(false);
    expect(s.d.store.lane("no-home")).toBeUndefined();
  });

  test("an explicit remote --cwd is kept as given and asks no home", async () => {
    const s = setup();
    windowsMachine(s);
    const lane = await startLane(s.d, "explicit", s.brief, { machine: MACHINE, cwd: "D:\\work" });
    expect(lane.cwd).toBe("D:\\work");
    expect(s.w.hc.calls.some((a) => a[0] === "exec" && a.some((x) => x.includes("USERPROFILE")))).toBe(false);
  });
});
