// `dori start --on <machine>` (r1-r5): the terminal opens on another hc machine while the record, delivery and
// close stay at the hub. Local lanes (no --on) are pinned by the existing suites.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { done, ready, startLane } from "../src/lanes.ts";
import { send } from "../src/inbox.ts";
import { laneStatusLines } from "../src/status-scan.ts";
import { createArgv } from "../src/runtime/hc/sessions.ts";
import { parseRef } from "../src/runtime/types.ts";
import { refFromText, refText } from "../src/refs.ts";
import { inboxFile } from "../src/inbox-files.ts";
import { dutyTick } from "../src/duty.ts";
import { HcRuntime } from "../src/runtime/hc/index.ts";
import { setup } from "./harness-setup.ts";

const MACHINE = "macbox";
const REMOTE_ID = `${MACHINE}/t1`;

const startRemote = async (key = "remote-lane") => {
  const s = setup();
  const lane = await startLane(s.d, key, s.brief, { cwd: "/Users/tester/work", machine: MACHINE });
  return { ...s, lane };
};

describe("dori start --on (r1, r5)", () => {
  test("opens the terminal on the named machine with the remote cwd, records machine, and makes no worktree", async () => {
    const { w, d, lane } = await startRemote();
    expect(lane.machine).toBe(MACHINE);
    expect(lane.sessionRef.runtime).toBe("hc");
    expect(lane.sessionRef.id).toBe(REMOTE_ID);
    expect(lane.cwd).toBe("/Users/tester/work");
    expect(lane.worktree).toBeUndefined();
    expect(lane.repo).toBeUndefined();
    expect(lane.baseSha).toBeUndefined();
    const run = w.hc.calls.find((a) => a[0] === "run")!;
    expect(run).toBeDefined();
    expect(run.slice(0, 3)).toEqual(["run", "--on", MACHINE]);
    expect(run).toContain("--cwd");
    expect(run[run.indexOf("--cwd") + 1]).toBe("/Users/tester/work");
    expect(w.calls.filter((c) => c.cmd === "git" && c.argv.join(" ").includes("worktree add"))).toEqual([]);
    expect(d.store.lane("remote-lane")?.machine).toBe(MACHINE);
    // The brief copy stays at the hub; the remote kickoff carries the brief text itself.
    const kickoff = w.hc.sent.find((s) => s.id === REMOTE_ID);
    expect(kickoff?.text).toContain("Fix the flaky login test.");
    expect(kickoff?.text).toContain("Your lane key is remote-lane.");
  });

  test("forces hc even when the hub default runtime is herdr, with a POSIX program argv on a Windows hub", async () => {
    const { w } = await startRemote();
    expect(w.hc.calls.some((a) => a[0] === "run")).toBe(true);
    const argv = createArgv(
      { name: "x", role: "lane", container: "tab", cwd: "/w", env: { A: "1" }, machine: MACHINE },
      "sh",
      undefined,
      "win32",
    );
    expect(argv.slice(0, 3)).toEqual(["run", "--on", MACHINE]);
    expect(argv).toContain("env");
    expect(argv).not.toContain("powershell");
  });

  test("remote kickoff carries no hub path, checkout guidance, or hub home export, and says to report in terminal output", async () => {
    const { w, d } = await startRemote();
    const kickoff = w.hc.sent.find((s) => s.id === REMOTE_ID)?.text ?? "";
    expect(kickoff).toContain("terminal output");
    expect(kickoff.toLowerCase()).not.toContain("worktree");
    expect(kickoff).not.toContain("DORI_HOME");
    expect(kickoff).not.toContain(d.store.root);
    expect(kickoff).not.toContain(`${d.doriCmd} report`);
    expect(kickoff).not.toContain(`${d.doriCmd} ready`);
    const run = w.hc.calls.find((a) => a[0] === "run")!;
    expect(run.some((a) => a.startsWith("DORI_HOME="))).toBe(false);
  });

  test("the remote lane carries the test temp root as the same home-relative path", async () => {
    const saved = process.env["DORI_TEST_TMP"];
    delete process.env["DORI_TEST_TMP"];
    let run: readonly string[];
    try {
      const { w } = await startRemote();
      run = w.hc.calls.find((a) => a[0] === "run")!;
    } finally {
      if (saved === undefined) delete process.env["DORI_TEST_TMP"];
      else process.env["DORI_TEST_TMP"] = saved;
    }
    expect(run).toContain("DORI_TEST_TMP=state/test-tmp");
    expect(run.some((a) => a.startsWith("DORI_TEST_TMP=") && /[:\\]/.test(a))).toBe(false);
  });

  test("an absolute local DORI_TEST_TMP is not forwarded to another machine", async () => {
    const saved = process.env["DORI_TEST_TMP"];
    process.env["DORI_TEST_TMP"] = "/scratch/local-only";
    try {
      const { w } = await startRemote();
      const run = w.hc.calls.find((a) => a[0] === "run")!;
      expect(run.some((a) => a.startsWith("DORI_TEST_TMP="))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env["DORI_TEST_TMP"];
      else process.env["DORI_TEST_TMP"] = saved;
    }
  });

  test("remote hc create pins shell to sh even when the hub SHELL is a foreign zsh", async () => {
    const { w } = await startRemote();
    const rt = new HcRuntime(w.hc.exec, { env: { SHELL: "/usr/bin/zsh" }, sleep: async () => {}, log: () => {} });
    w.hc.calls.length = 0;
    await rt.create({ name: "x", role: "lane", container: "tab", cwd: "/w", env: { A: "1" }, machine: MACHINE });
    const run = w.hc.calls.find((a) => a[0] === "run")!;
    expect(run.at(-1)).toBe("sh");
    expect(run).not.toContain("/usr/bin/zsh");
  });

  test("status marks a lane on an unreachable machine UNREACHABLE, not STALE, when the probe throws", async () => {
    const { w, d, lane } = await startRemote();
    w.hc.knobs.getError = "unavailable";
    const lines = await laneStatusLines(d, [lane]);
    expect(lines.some((l) => l.startsWith(`UNREACHABLE remote-lane=${REMOTE_ID}`))).toBe(true);
    expect(lines.some((l) => l.startsWith("STALE remote-lane"))).toBe(false);
  });

  test("refuses empty and out-of-charset machine names before opening anything", async () => {
    const { w, d, brief } = setup();
    for (const bad of ["", " ", "a:b", "a\\b", "a*b", "%2F", "a/b", "a b"]) {
      await expect(startLane(d, "bad-on2", brief, { machine: bad })).rejects.toThrow("--on");
      expect(d.store.lane("bad-on2")).toBeUndefined();
    }
    expect(w.hc.calls).toEqual([]);
    const ok = await startLane(d, "good-on", brief, { cwd: "/w", machine: "mac-1_x.y" });
    expect(ok.machine).toBe("mac-1_x.y");
  });

  test("refuses a machine name with a slash or spaces before opening anything", async () => {
    const { w, d, brief } = setup();
    await expect(startLane(d, "bad-on", brief, { machine: "a/b" })).rejects.toThrow("--on a/b");
    expect(w.hc.calls).toEqual([]);
    expect(d.store.lane("bad-on")).toBeUndefined();
  });
});

describe("remote lane record and delivery (r2, r3)", () => {
  test("status shows the <machine>/tN address and does not call the remote lane stale", async () => {
    const { d, lane } = await startRemote();
    const lines = await laneStatusLines(d, [lane]);
    const text = lines.join("\n");
    expect(text).toContain(REMOTE_ID);
    expect(text).not.toContain("STALE");
    expect(refText(lane.sessionRef)).toBe(REMOTE_ID);
  });

  test("send to the lane key delivers through hc to the remote terminal id", async () => {
    const { w, d } = await startRemote();
    const t = w.hc.terminals.get(REMOTE_ID)!;
    t.status = { state: "idle", app: "omo" };
    w.hc.sent.length = 0;
    expect(await send(d, "remote-lane", "hello remote", "lead")).toBe("DELIVERED");
    expect(w.hc.sent).toContainEqual({ id: REMOTE_ID, text: "hello remote" });
  });

  test("report and ready still record against the remote lane", async () => {
    const { d } = await startRemote();
    const { report } = await import("../src/lanes.ts");
    await report(d, "remote-lane", "milestone reached");
    expect(d.store.lane("remote-lane")?.log.at(-1)?.text).toBe("milestone reached");
    await ready(d, "remote-lane", "done here", ["file:///evidence"]);
    expect(d.store.lane("remote-lane")?.status).toBe("ready");
  });

  test("a remote hc ref round-trips through parseRef and its inbox file stays one file", async () => {
    expect(parseRef(`hc:${REMOTE_ID}`)).toEqual({ runtime: "hc", id: REMOTE_ID });
    expect(parseRef(REMOTE_ID)).toEqual({ runtime: "hc", id: REMOTE_ID });
    expect(refFromText(REMOTE_ID)).toEqual({ runtime: "hc", id: REMOTE_ID });
    const { d } = await startRemote();
    const ref = d.store.lane("remote-lane")!.sessionRef;
    expect(inboxFile(d.store.root, ref)).toBe(join(d.store.root, "inbox", "hc--macbox%2Ft1.jsonl"));
  });
});

describe("closing a remote lane (r4)", () => {
  test("done ends the remote terminal via hc kill and closes the lane", async () => {
    const { w, d } = await startRemote();
    await ready(d, "remote-lane", "finished", ["file:///evidence"]);
    await done(d, "remote-lane");
    expect(w.hc.calls).toContainEqual(["kill", REMOTE_ID]);
    expect(d.store.lane("remote-lane")?.status).toBe("done");
  });

  test("done --drop ends the remote terminal and drops the lane", async () => {
    const { w, d } = await startRemote();
    await done(d, "remote-lane", { drop: "no longer needed" });
    expect(w.hc.calls).toContainEqual(["kill", REMOTE_ID]);
    expect(d.store.lane("remote-lane")?.status).toBe("dropped");
  });

  test("done --drop still kills the remote terminal when the probe fails", async () => {
    const { w, d } = await startRemote();
    w.hc.knobs.getError = "unavailable";
    await done(d, "remote-lane", { drop: "probe is down" });
    expect(w.hc.calls).toContainEqual(["kill", REMOTE_ID]);
    expect(w.hc.terminals.get(REMOTE_ID)?.state).not.toBe("live");
    expect(d.store.lane("remote-lane")?.status).toBe("dropped");
  });

  test("duty nudges a remote lane to write its report file, with no hub command", async () => {
    const { w, d, lane } = await startRemote();
    const t = w.hc.terminals.get(REMOTE_ID)!;
    t.status = { state: "working", app: "omo" };
    t.screen = "working on it";
    w.clock = lane.createdAt;
    await dutyTick(d);
    w.clock = lane.createdAt + 5 * 60_000;
    await dutyTick(d);
    t.status = { state: "idle", app: "omo" };
    w.hc.sent.length = 0;
    w.clock = lane.createdAt + 10 * 60_000;
    expect(await dutyTick(d)).toContainEqual({ lane: "remote-lane", action: "nudge-1" });
    const nudge = w.hc.sent.at(-1)?.text ?? "";
    expect(nudge).toContain("dori-reports/remote-lane.md");
    expect(nudge).toContain("status: ready");
    expect(nudge).not.toContain("DORI_HOME");
    expect(nudge).not.toContain(`${d.doriCmd} ready`);
    expect(nudge.toLowerCase()).not.toContain("worktree");
  });

  test("a failed remote kill warns but done still closes the lane", async () => {
    const { w, d } = await startRemote();
    await ready(d, "remote-lane", "finished", ["file:///evidence"]);
    w.hc.knobs.killError = "unavailable";
    const note = await done(d, "remote-lane");
    expect(note).toContain(`could not end remote terminal ${REMOTE_ID}`);
    expect(d.store.lane("remote-lane")?.status).toBe("done");
  });
});
