import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { up } from "../src/cli-up.ts";
import { leadStarting } from "../src/lead-starting.ts";
import { writeLeadSession } from "../src/lead-session.ts";
import type { ProcNode } from "../src/process-tree.ts";
import { ensureUpCheck } from "../src/supervisors/ensure-up.ts";
import { World } from "./fake.ts";
import { terminal } from "./fake-hc.ts";
import { captureIo } from "./inbox-setup.ts";

const SHELL_PID = 500;
const PROMPT = "PS C:\\Users\\USER> ";
const LEAD = { runtime: "hc", id: "t1" } as const;

const shell = (): ProcNode => ({ pid: SHELL_PID, exe: "powershell.exe" });
const tui = (): ProcNode => ({ pid: SHELL_PID + 1, parent: SHELL_PID, exe: "omo.exe" });

function deadHcWorld(): World {
  const w = new World();
  w.hc.terminals.set(
    "t1",
    terminal({
      pid: SHELL_PID,
      status: { state: "working", app: "omo" },
      foreground: { name: "powershell", argv: ["powershell.exe"], pid: SHELL_PID },
      screen: PROMPT,
    }),
  );
  w.tree = [shell()];
  return w;
}

describe("hc lead liveness through ensure-up and dori up", () => {
  test("ensure-up reads a stale working TUI as down and runs dori up once", async () => {
    const w = deadHcWorld();
    const d = w.deps({ runtime: "hc" });
    d.store.setRole("lead", LEAD);
    let calls = 0;
    const lines: string[] = [];
    const state = await ensureUpCheck({
      home: d.store.root,
      exec: d.exec,
      tree: w.treeProvider,
      up: async () => {
        calls += 1;
        return { code: 0, detail: "" };
      },
      log: () => {},
      report: (_s, line) => lines.push(line),
    });
    expect(state).toBe("down");
    expect(calls).toBe(1);
    expect(lines.join("\n")).toContain("lead pane has no agent");
  });

  test("ensure-up leaves a live hc TUI alive", async () => {
    const w = deadHcWorld();
    w.tree = [shell(), tui()];
    const d = w.deps({ runtime: "hc" });
    d.store.setRole("lead", LEAD);
    let calls = 0;
    expect(
      await ensureUpCheck({
        home: d.store.root,
        exec: d.exec,
        tree: w.treeProvider,
        up: async () => {
          calls += 1;
          return { code: 0, detail: "" };
        },
        log: () => {},
      }),
    ).toBe("alive");
    expect(calls).toBe(0);
  });

  test("dori up revives a dead hc TUI with --session <pointer file>, once", async () => {
    const w = deadHcWorld();
    const d = w.deps({ runtime: "hc" });
    const session = join(d.store.root, "lead-session.jsonl");
    writeFileSync(session, '{"type":"session"}\n');
    d.store.setRole("lead", LEAD);
    writeLeadSession(d.store.root, LEAD, session);
    const { out } = await captureIo(async () => {
      await up(d, "/w");
      return 0;
    });
    expect(out).toContain("UP lead revived in hc:t1");
    expect(d.store.roles().lead).toEqual(LEAD);
    expect(leadStarting(d.store.root).starting).toBe(true);
    const sent = w.hc.sent.filter((s) => s.id === "t1").map((s) => s.text);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`--session '${session}'`);
    expect(w.hc.calls.filter((c) => c[0] === "run")).toHaveLength(0);
    const again = await captureIo(async () => {
      await up(d, "/w");
      return 0;
    });
    expect(again.out).toContain("UP lead starting");
    expect(w.hc.sent.filter((s) => s.id === "t1")).toHaveLength(1);
  });
});
