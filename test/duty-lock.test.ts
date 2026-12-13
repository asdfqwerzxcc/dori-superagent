import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { main } from "../src/cli.ts";
import { dutyPids, liveDuties, registerDuty, unregisterDuty, waitDutyFree } from "../src/duty-instance.ts";
import { acquire, release } from "../src/loop-lock.ts";
import { processStartTimeMs, terminateProcess } from "../src/process-liveness.ts";
import { Refusal } from "../src/refusal.ts";
import { World } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";
import { tempDir } from "./temp-registry.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts");

const lockBody = (pid: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ pid, at: 1_000, nonce: "foreign", ...extra });

const statusOf = async (d: ReturnType<World["deps"]>): Promise<string[]> =>
  (await captureIo(() => main(["duty", "status"], d))).out.split("\n");

const instanceFile = (home: string, pid: number, startedAt: number | string): string =>
  join(home, "duty", "instances", `${pid}-${startedAt}.json`);

const writeInstance = (home: string, pid: number, startedAt: number | null): void => {
  mkdirSync(join(home, "duty", "instances"), { recursive: true });
  writeFileSync(instanceFile(home, pid, startedAt ?? "unknown"), JSON.stringify({ pid, startedAt, at: 1_000 }));
};

describe("one duty loop per home", () => {
  test("a second dori duty refuses while a live loop holds duty/lock, and runs once the lock is released", async () => {
    const d = new World().deps();
    const lock = d.store.lockPath("duty");
    const first = acquire(d, lock);
    if (!("nonce" in first)) throw new Error(`could not take the lock: ${first.holder}`);
    await expect(main(["duty", "--once"], d)).rejects.toThrow(Refusal);
    await expect(main(["duty", "--once"], d)).rejects.toThrow(
      new RegExp(`another duty loop runs in this home; refusing a second \\(locked by pid ${process.pid} started `),
    );
    release(d, first.nonce, lock);
    expect((await captureIo(() => main(["duty", "--once"], d))).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("the hourly loop's lock is separate: holding it does not stop the duty loop", async () => {
    const d = new World().deps();
    const loop = acquire(d);
    if (!("nonce" in loop)) throw new Error("could not take the loop lock");
    expect((await captureIo(() => main(["duty", "--once"], d))).code).toBe(0);
    release(d, loop.nonce);
  });

  test("a dead owner's lock is reclaimed and the next duty runs", async () => {
    const d = new World().deps();
    const lock = d.store.lockPath("duty");
    writeFileSync(lock, lockBody(2_147_483_647, { startedAt: 1 }));
    expect((await captureIo(() => main(["duty", "--once"], d))).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("a live pid the OS reused is not the lock's owner: the lock is reclaimed", async () => {
    const d = new World().deps();
    const lock = d.store.lockPath("duty");
    const began = processStartTimeMs(process.ppid);
    if (began === null) throw new Error("the parent has no readable OS start");
    writeFileSync(lock, lockBody(process.ppid, { startedAt: began - 3_600_000 }));
    expect((await captureIo(() => main(["duty", "--once"], d))).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("a live pid with the recorded start time is the owner: the second start refuses", async () => {
    const d = new World().deps();
    const lock = d.store.lockPath("duty");
    const began = processStartTimeMs(process.ppid);
    if (began === null) throw new Error("the parent has no readable OS start");
    writeFileSync(lock, lockBody(process.ppid, { startedAt: began }));
    await expect(main(["duty", "--once"], d)).rejects.toThrow(`locked by pid ${process.ppid}`);
  });
});

describe("dori duty status", () => {
  test("no lock and no process reads as not running", async () => {
    expect(await statusOf(new World().deps())).toEqual(["DUTY not running instances=0", "DUTY lock none"]);
  });

  test("a stale lock is reported as stale, never as running", async () => {
    const d = new World().deps();
    writeFileSync(d.store.lockPath("duty"), lockBody(2_147_483_647, { startedAt: 1 }));
    const lines = await statusOf(d);
    expect(lines[0]).toBe("DUTY not running instances=0");
    expect(lines[1]).toStartWith("DUTY lock pid=2147483647");
    expect(lines[1]).toContain("stale");
  });

  test("a live lock owner is counted, and a kill switch is shown beside it", async () => {
    const d = new World().deps();
    const held = acquire(d, d.store.lockPath("duty"));
    if (!("nonce" in held)) throw new Error(`could not take the lock: ${held.holder}`);
    expect((await statusOf(d))[0]).toBe(`DUTY running instances=1 pid=${process.pid}`);
    d.store.setStop(d.now(), "maintenance", "duty");
    expect((await statusOf(d))[0]).toBe(`DUTY stopped: maintenance instances=1 pid=${process.pid}`);
    release(d, held.nonce, d.store.lockPath("duty"));
  });
});

describe("duty instance registry", () => {
  test("a duty registers itself and leaves nothing behind on stop", () => {
    const home = tempDir("dori-duty-inst-");
    const me = registerDuty(home, 1_000);
    if (me === undefined) throw new Error("the registry did not record this process");
    expect(me.pid).toBe(process.pid);
    expect(liveDuties(home)).toEqual([me]);
    unregisterDuty(home, me);
    expect(liveDuties(home)).toEqual([]);
    expect(readdirSync(join(home, "duty", "instances"))).toEqual([]);
  });

  test("entries whose pid died or was reused are pruned, a live one is kept", () => {
    const home = tempDir("dori-duty-inst-");
    const me = registerDuty(home, 1_000);
    if (me === undefined) throw new Error("the registry did not record this process");
    writeInstance(home, 2_147_483_647, 1);
    writeInstance(home, process.ppid, 0);
    expect(liveDuties(home).map((i) => i.pid)).toEqual([process.pid]);
    expect(existsSync(instanceFile(home, 2_147_483_647, 1))).toBe(false);
    expect(existsSync(instanceFile(home, process.ppid, 0))).toBe(false);
  });

  test("a duty from before the registry is counted by its live lock, never by a dead one", () => {
    const home = tempDir("dori-duty-inst-");
    mkdirSync(join(home, "duty"), { recursive: true });
    const lock = join(home, "duty", "lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: 1_000, nonce: "legacy" }));
    expect(dutyPids(home)).toEqual([process.pid]);
    writeFileSync(lock, JSON.stringify({ pid: 2_147_483_647, at: 1_000, nonce: "dead" }));
    expect(dutyPids(home)).toEqual([]);
  });
});

describe("supervisor waits for a foreign duty", () => {
  test("one holder is logged once with the counter, and the wait ends when the lock frees", async () => {
    const home = tempDir("dori-duty-inst-");
    mkdirSync(join(home, "duty"), { recursive: true });
    const lock = join(home, "duty", "lock");
    const began = processStartTimeMs(process.pid);
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: 1_000, nonce: "holder", startedAt: began }));
    const lines: string[] = [];
    let polls = 0;
    const duplicates = await waitDutyFree(home, {
      log: (line) => lines.push(line),
      sleep: async () => {
        polls += 1;
        if (polls === 3) writeFileSync(lock, JSON.stringify({ pid: 2_147_483_647, at: 1, nonce: "dead" }));
      },
    });
    expect(duplicates).toBe(1);
    expect(polls).toBe(3);
    expect(lines).toEqual([
      `SUPERVISED duty_duplicate pid=${process.pid} count=1 (a live duty owns the lock; not starting a second)`,
      "SUPERVISED duty_single_instance duplicates=1",
    ]);
  });

  test("a free or dead lock starts at once, with no log line", async () => {
    const home = tempDir("dori-duty-inst-");
    const lines: string[] = [];
    let slept = 0;
    expect(
      await waitDutyFree(home, {
        log: (line) => lines.push(line),
        sleep: async () => {
          slept += 1;
        },
      }),
    ).toBe(0);
    expect(lines).toEqual([]);
    expect(slept).toBe(0);
  });
});

describe("concurrent starts", () => {
  test("four duty starts at once leave exactly one survivor, the rest refusing, and its lock is reclaimed after a kill", async () => {
    const home = tempDir("dori-duty-race-");
    const env = { ...process.env, DORI_HOME: home, DORI_TELEMETRY: "0" };
    const spawn = (args: readonly string[]) =>
      Bun.spawn([process.execPath, cli, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
    const procs = Array.from({ length: 4 }, () => spawn(["duty", "--interval", "60"]));
    // Three starts must refuse and exit; the fourth keeps the lock. Each exit is the signal, so no timer is guessed.
    const exited = new Set<number>();
    while (exited.size < procs.length - 1) {
      exited.add(
        await Promise.race(
          procs.map((proc, i) => (exited.has(i) ? new Promise<never>(() => {}) : proc.exited.then(() => i))),
        ),
      );
    }
    const winners = procs.filter((p) => p.exitCode === null);
    expect(winners).toHaveLength(1);
    const winner = winners[0] as (typeof procs)[number];
    for (const loser of procs.filter((p) => p !== winner)) {
      expect(await loser.exited).toBe(2);
      expect(await new Response(loser.stderr).text()).toContain(
        "another duty loop runs in this home; refusing a second",
      );
    }
    const lock = JSON.parse(readFileSync(join(home, "duty", "lock"), "utf8")) as {
      pid: number;
      startedAt?: number;
    };
    expect(lock.pid).toBe(winner.pid);
    const began = processStartTimeMs(winner.pid);
    expect(began).not.toBeNull();
    expect(Math.abs((lock.startedAt ?? 0) - (began ?? 0))).toBeLessThan(10_000);
    expect((await new Response(spawn(["duty", "status"]).stdout).text()).trim()).toContain(
      `DUTY running instances=1 pid=${winner.pid}`,
    );
    // The identity is confirmed (the lock names this pid and the OS agrees on its start), so ending it is safe.
    expect(terminateProcess(winner.pid)).toBe(true);
    await winner.exited;
    const next = spawn(["duty", "--once"]);
    expect(await next.exited).toBe(0);
    expect(existsSync(join(home, "duty", "lock"))).toBe(false);
  });
});
