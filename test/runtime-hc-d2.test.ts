import { describe, expect, test } from "bun:test";
import type { ProcNode } from "../src/process-tree.ts";
import { terminal } from "./fake-hc.ts";
import { rig, T1 } from "./hc-rig.ts";

// r1: hc keeps the last OSC 7501 word after its TUI exits. The terminal's root pid (the shell) and the OS tree decide:
// a childless shell is dead whatever the word says, a live TUI keeps its word, and an unreadable tree is doubt.

const ROOT = 900;
const shell = (): ProcNode => ({ pid: ROOT, exe: "powershell.exe" });
const tui = (): ProcNode => ({ pid: ROOT + 1, parent: ROOT, exe: "omo.exe" });

describe("hc D2 liveness", () => {
  test("stale working over a childless shell reads shell/exited with no agent", async () => {
    const { rt } = rig(
      { t1: terminal({ pid: ROOT, status: { state: "working", app: "omo" } }) },
      {},
      "linux",
      async () => [shell()],
    );
    const p = await rt.probe(T1);
    expect(p).toMatchObject({ status: "shell", liveness: "exited", shellInFront: true, rootPid: ROOT });
    expect(p.agent).toBeUndefined();
  });

  test("a live TUI under the root shell keeps working and reads alive", async () => {
    const { rt } = rig(
      {
        t1: terminal({
          pid: ROOT,
          status: { state: "working", app: "omo" },
          screen: "── • Working (8s • esc to interrupt) ──\n❯",
        }),
      },
      {},
      "linux",
      async () => [shell(), tui()],
    );
    expect(await rt.probe(T1)).toMatchObject({ status: "working", agent: "omo", liveness: "alive" });
  });

  test("a bare shell with no child is shell/exited too", async () => {
    const { rt } = rig(
      {
        t1: terminal({
          pid: ROOT,
          status: null,
          reported: false,
          foreground: { name: "powershell", argv: ["powershell.exe"], pid: ROOT },
        }),
      },
      {},
      "linux",
      async () => [shell()],
    );
    const p = await rt.probe(T1);
    expect(p).toMatchObject({ status: "shell", liveness: "exited", shellInFront: true });
    expect(p.agent).toBeUndefined();
  });

  test("an unreadable tree is doubt, never death", async () => {
    const { rt } = rig(
      { t1: terminal({ pid: ROOT, status: { state: "working", app: "omo" } }) },
      {},
      "linux",
      async () => undefined,
    );
    expect(await rt.probe(T1)).toMatchObject({ status: "working", agent: "omo", liveness: "doubt" });
    const thrown = rig(
      { t1: terminal({ pid: ROOT, status: { state: "working", app: "omo" } }) },
      {},
      "linux",
      async () => {
        throw new Error("ps failed");
      },
    );
    expect(await thrown.rt.probe(T1)).toMatchObject({ status: "working", liveness: "doubt" });
  });

  test("a terminal hc no longer knows is gone without reading a tree", async () => {
    const { rt } = rig();
    expect(await rt.probe(T1)).toEqual({ status: "gone", shellInFront: false });
  });
});
