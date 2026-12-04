import { describe, expect, test } from "bun:test";
import { laneHistory } from "../src/lane-retire.ts";
import { lose, setup } from "./loop-setup.ts";

describe("the hourly loop retries a lost item", () => {
  test("one tick reopens the item, starts it under its key, and records no failed start", async () => {
    const { w, d, add, tick } = setup();
    add("retry-me");
    await tick({ maxStarts: 1 });
    const first = d.store.lane("retry-me")!;
    w.panes.delete(first.paneId);
    lose(d, "retry-me");

    const run = await tick({ maxStarts: 1 });
    expect(run.synced).toEqual(["retry-me reopened (lane lost, attempt 1)"]);
    expect(run.started).toEqual(["retry-me (p5)"]);
    expect(run.findings.filter((f) => f.startsWith("start retry-me failed"))).toEqual([]);
    const item = d.store.item("retry-me")!;
    expect(item).toMatchObject({ status: "running", attempts: 1 });
    expect(item.startFailures).toBeUndefined();

    const lane = d.store.lane("retry-me")!;
    expect(lane.status).toBe("working");
    expect(lane.paneId).not.toBe(first.paneId);
    expect(d.store.lanes().filter((l) => l.status === "working")).toHaveLength(1);
    expect(laneHistory(d, "retry-me")).toHaveLength(1);
  });

  test("a never-retried lost lane still reaches the audit and the 24h reminder", async () => {
    const { w, d, add, tick } = setup();
    add("left-behind");
    await tick({ maxStarts: 1 });
    w.panes.delete(d.store.lane("left-behind")!.paneId);
    lose(d, "left-behind");

    const run = await tick({ maxStarts: 0 });
    expect(run.findings.some((f) => f.startsWith("left-behind lost "))).toBe(true);
    expect(run.status!.lost).toEqual([{ key: "left-behind", hours: 0 }]);
    expect(laneHistory(d, "left-behind")).toEqual([]);
  });

  test("a retried key is not left in the run's lost list or findings", async () => {
    const { w, d, add, tick } = setup();
    add("same-run");
    await tick({ maxStarts: 1 });
    w.panes.delete(d.store.lane("same-run")!.paneId);
    lose(d, "same-run");

    const run = await tick({ maxStarts: 1 });
    expect(run.started).toEqual(["same-run (p5)"]);
    expect(run.findings.filter((f) => f.includes("same-run lost "))).toEqual([]);
    expect(run.status!.lost).toEqual([]);
  });
});
