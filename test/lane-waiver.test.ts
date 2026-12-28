import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { mergeLane } from "../src/lane-land.ts";
import { captureIo } from "./inbox-setup.ts";
import { laneFixture, laneGh, receiptAt, repoName, tipA, url } from "./lane-land-setup.ts";

const NO_CHECKS = { code: 1, stdout: "", stderr: "no checks reported on the 'main' branch" } as const;

const noChecksLane = (opts: Parameters<typeof laneGh>[1] = {}) => {
  const fixture = laneFixture();
  receiptAt(fixture.d, tipA);
  laneGh(fixture.w, { checks: NO_CHECKS, workflows: 1, ...opts });
  return fixture;
};

const mergeCalls = (w: ReturnType<typeof laneFixture>["w"]) =>
  w.calls.filter((call) => call.cmd === "gh" && call.argv[1] === "merge");

const outcomes = (w: ReturnType<typeof laneFixture>["w"]): unknown[] =>
  w.usage.filter((e) => e.name === "dori.merge_decided").map((e) => (e as { outcome: string }).outcome);

const failure = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (e: unknown) => e,
  );

describe("lane merge check gate without waivers", () => {
  test("a repository with no workflows lands checks=none", async () => {
    const fixture = laneFixture();
    receiptAt(fixture.d, tipA);
    laneGh(fixture.w, { checks: NO_CHECKS, workflows: 0 });
    const lines = await mergeLane(fixture.d, "alpha");
    expect(lines.at(-1)).toBe(
      `MERGED lane/alpha head=${tipA.slice(0, 12)} repo=${repoName} pr=#7 ${url} checks=none branch=deleted`,
    );
    expect(mergeCalls(fixture.w)).toHaveLength(1);
    expect(outcomes(fixture.w)).toEqual(["merged"]);
  });

  test("a no-checks lane with workflows refuses with the check gate's words", async () => {
    const { w, d } = noChecksLane();
    const refused = await failure(mergeLane(d, "alpha"));
    expect((refused as Error).message).toBe(
      `MERGE_REFUSED lane alpha: PR #7 (${url}) is not ready: no checks reported but ${repoName} has 1 workflow(s); ` +
        "checks may not have registered; rerun dori merge alpha once checks and the workflow are green",
    );
    expect(mergeCalls(w)).toHaveLength(0);
    expect(outcomes(w)).toEqual(["checks_red"]);
  });

  test("red checks and failed or unreadable workflow runs keep their own refusals", async () => {
    const red = noChecksLane({ checks: [{ name: "test", bucket: "fail" }] });
    await expect(mergeLane(red.d, "alpha")).rejects.toThrow("checks not green: test=fail");
    expect(mergeCalls(red.w)).toHaveLength(0);

    const failed = noChecksLane({ runs: { status: "completed", conclusion: "failure" } });
    await expect(mergeLane(failed.d, "alpha")).rejects.toThrow("ci=failure");
    expect(mergeCalls(failed.w)).toHaveLength(0);

    const unreadable = noChecksLane({ runs: "fail" });
    await expect(mergeLane(unreadable.d, "alpha")).rejects.toThrow("could not be read: HTTP 403");
    expect(mergeCalls(unreadable.w)).toHaveLength(0);
  });

  test("a BLOCK or missing receipt still refuses before any gh call", async () => {
    const blocked = laneFixture();
    receiptAt(blocked.d, tipA, "BLOCK");
    laneGh(blocked.w, { checks: NO_CHECKS, workflows: 1 });
    await expect(mergeLane(blocked.d, "alpha")).rejects.toThrow("is BLOCK");
    expect(blocked.w.calls.some((call) => call.cmd === "gh")).toBe(false);

    const missing = laneFixture();
    laneGh(missing.w, { checks: NO_CHECKS, workflows: 1 });
    await expect(mergeLane(missing.d, "alpha")).rejects.toThrow("no review receipt");
    expect(missing.w.calls.some((call) => call.cmd === "gh")).toBe(false);
  });

  test("the removed --waiver flag is refused before any push", async () => {
    const { w, d } = noChecksLane();
    await expect(captureIo(() => main(["merge", "alpha", "--waiver", "Actions is disabled"], d))).rejects.toThrow(
      "--waiver was removed",
    );
    expect(w.calls.some((call) => call.cmd === "git" && call.argv.includes("push"))).toBe(false);
    expect(mergeCalls(w)).toHaveLength(0);
  });
});
