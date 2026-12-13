import {
  backlogAdd,
  backlogDecide,
  backlogDrop,
  backlogImport,
  IMPORT_LIMIT,
  reconcileRunningItems,
} from "./backlog.ts";
import { need, one, textOf, USAGE, type Args } from "./cli-args.ts";
import { dutyPids, registerDuty, unregisterDuty } from "./duty-instance.ts";
import { dutyTick } from "./duty.ts";
import { requirePlacement } from "./placement.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import { HOUR, loopTick, msUntilNext, summary } from "./loop.ts";
import { DEFAULT_MAX_LANES, DEFAULT_MAX_STARTS } from "./loop-caps.ts";
import { acquire, lockHolder, release } from "./loop-lock.ts";

export async function runDuty(d: Deps, a: Args, x: string | undefined): Promise<number> {
  if (x === "stop") {
    d.store.setStop(d.now(), one(a, "text") ?? "stopped by hand", "duty");
    console.log("DUTY STOPPED");
    return 0;
  }
  if (x === "resume") {
    d.store.clearStop("duty");
    console.log("DUTY RESUMED");
    return 0;
  }
  if (x === "status") {
    const stop = d.store.stop("duty");
    // The lock alone lies after a crash: a dead owner's file still says "locked". The registry counts what runs.
    const pids = dutyPids(d.store.root);
    const state = stop ? `stopped: ${stop.reason}` : pids.length > 0 ? "running" : "not running";
    console.log(`DUTY ${state} instances=${pids.length}${pids.length > 0 ? ` pid=${pids.join(",")}` : ""}`);
    const lock = lockHolder(d.store.lockPath("duty"));
    if (lock === "missing") console.log("DUTY lock none");
    else if (lock === "corrupt") console.log("DUTY lock corrupt (the next start reclaims it)");
    else {
      const started = lock.startedAt === undefined ? "" : ` started=${new Date(lock.startedAt).toISOString()}`;
      const held = Math.max(0, Math.round((d.now() - lock.at) / 60_000));
      console.log(
        `DUTY lock pid=${lock.pid}${started} held=${held}m${lock.alive ? "" : " stale (owner gone; the next start reclaims it)"}`,
      );
    }
    return 0;
  }
  if (x !== undefined) throw new Refusal(`unknown duty command ${x}\n\n${USAGE}`);
  const interval = Number(one(a, "interval") ?? "60") * 1000;
  // Bun.sleep(NaN) and any Bun.sleep under 1 ms return at once, so a bad value would run duty passes back to back.
  if (!(Number.isFinite(interval) && interval >= 1))
    throw new Refusal("--interval must be a number of seconds, 0.001 or more");
  // One duty loop per home: two would deliver the same inbox twice and nudge every lane twice. The lock's owner carries
  // its OS start time, so a pid the OS reused is not mistaken for a live duty.
  const lock = d.store.lockPath("duty");
  const held = acquire(d, lock);
  if ("holder" in held) throw new Refusal(`another duty loop runs in this home; refusing a second (${held.holder})`);
  // Registered after the lock and removed before it: a status read pairs the lock with the process that owns it.
  const me = registerDuty(d.store.root, d.now());
  try {
    for (;;) {
      for (const e of await dutyTick(d))
        console.log(
          `DUTY ${[e.lane ?? e.pane ?? e.pr, e.action].filter(Boolean).join(" ")}${e.detail ? `: ${e.detail}` : ""}`,
        );
      if (one(a, "once")) break;
      await Bun.sleep(interval);
    }
  } finally {
    if (me !== undefined) unregisterDuty(d.store.root, me);
    release(d, held.nonce, lock);
  }
  return 0;
}

export async function runLoop(d: Deps, a: Args, x: string | undefined): Promise<number> {
  if (x === "stop") {
    d.store.setStop(d.now(), one(a, "text") ?? "stopped by hand");
    console.log("LOOP STOPPED");
    return 0;
  }
  if (x === "resume") {
    d.store.clearStop();
    console.log("LOOP RESUMED");
    return 0;
  }
  if (x === "status") {
    const stop = d.store.stop();
    const last = d.store.lastRun();
    const age = last ? Math.round((d.now() - last.at) / 60_000) : undefined;
    console.log(
      stop
        ? `stopped: ${stop.reason}`
        : `armed (no stop file; ${age === undefined ? "no run recorded yet" : `last run ${age}m ago`})`,
    );
    console.log(last ? summary(last) : "no run yet");
    return 0;
  }
  if (x !== undefined) throw new Refusal(`unknown loop command ${x}\n\n${USAGE}`);
  const interval = Number(one(a, "interval") ?? String(HOUR / 1000)) * 1000;
  const opts = {
    interval,
    maxLanes: Number(one(a, "max-lanes") ?? process.env["DORI_MAX_LANES"] ?? String(DEFAULT_MAX_LANES)),
    maxStarts: Number(one(a, "max-starts") ?? process.env["DORI_MAX_STARTS"] ?? String(DEFAULT_MAX_STARTS)),
    force: one(a, "force") === "true",
    ...((one(a, "max-load") ?? process.env["DORI_MAX_LOAD"])
      ? { maxLoad: Number(one(a, "max-load") ?? process.env["DORI_MAX_LOAD"]) }
      : {}),
  };
  const count = (n: number): boolean => Number.isInteger(n) && n >= 0;
  if (
    !(Number.isFinite(interval) && interval > 0) ||
    !count(opts.maxLanes) ||
    !count(opts.maxStarts) ||
    !(opts.maxLoad === undefined || (Number.isFinite(opts.maxLoad) && opts.maxLoad > 0))
  ) {
    throw new Refusal(
      "--interval and --max-load must be finite positive numbers; --max-lanes and --max-starts whole numbers >= 0",
    );
  }
  for (;;) {
    try {
      const run = await loopTick(d, opts);
      console.log(
        run.skipped
          ? `LOOP skipped: ${run.skipped}`
          : `LOOP started=${run.started.length} findings=${run.findings.length} asked=${run.asked.length}`,
      );
    } catch (e) {
      console.error(`LOOP ERROR ${e instanceof Error ? e.message : String(e)}`);
      if (one(a, "once")) return 1;
    }
    if (one(a, "once")) break;
    opts.force = false;
    await Bun.sleep(msUntilNext(d, interval));
  }
  return 0;
}

export async function runBacklog(d: Deps, a: Args, x: string | undefined): Promise<number> {
  if (x === "add") {
    const id = need(a.pos[2], "item id");
    const p = one(a, "priority");
    const title = one(a, "title");
    const cwd = one(a, "cwd");
    const repo = one(a, "repo");
    const decision = one(a, "decision");
    const brief = need(one(a, "brief"), "--brief");
    requirePlacement(brief);
    const item = backlogAdd(d, id, brief, {
      ...(title !== undefined ? { title } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(repo !== undefined ? { repo } : {}),
      ...(decision !== undefined ? { decision } : {}),
      ...(p !== undefined ? { priority: Number(p) } : {}),
    });
    console.log(`ADDED ${item.id} p${item.priority}${item.decision ? " (needs decision)" : ""}`);
  } else if (x === "list" || x === undefined) {
    // Read path: a lane that closed left the item at running, so reconcile before showing it. Attempts stay put.
    reconcileRunningItems(d, { countAttempts: false });
    for (const i of d.store.items()) {
      console.log(
        `${i.id.padEnd(24)} ${i.status.padEnd(8)} p${i.priority}  ${i.decision ? `DECIDE: ${i.decision}` : i.title}`,
      );
    }
  } else if (x === "decide") {
    const id = need(a.pos[2], "item id");
    backlogDecide(d, id, await textOf(a));
    console.log(`DECIDED ${id}`);
  } else if (x === "drop") {
    const id = need(a.pos[2], "item id");
    backlogDrop(d, id, one(a, "text"));
    console.log(`DROPPED ${id}`);
  } else if (x === "import") {
    const { added, needsPlacement, capped } = await backlogImport(
      d,
      need(a.pos[2], "owner/repo"),
      one(a, "label") ?? "dori",
      one(a, "cwd"),
    );
    console.log(`IMPORTED ${added.length}${added.length ? `: ${added.join(", ")}` : ""}`);
    if (needsPlacement.length)
      console.log(
        `NEEDS PLACEMENT ${needsPlacement.join(", ")}: add a 'Placement: web | app:vault | app:bridge | app:confirm | none' line to the issue body and import again (app:* also needs a 'Why app:' line)`,
      );
    if (capped)
      console.error(
        `WARNING: gh returned ${IMPORT_LIMIT} issues, the import limit; some labelled issues may be missing`,
      );
  } else {
    throw new Refusal(`unknown backlog command ${x}\n\n${USAGE}`);
  }
  return 0;
}
