import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { status } from "../src/cli-up.ts";
import { mergeLane } from "../src/lane-land.ts";
import { captureIo } from "./inbox-setup.ts";
import { laneFixture, laneGh, receiptAt, repoName, tipA, url } from "./lane-land-setup.ts";

// GitHub Actions is disabled on the fork: no check can register, so the check gate's no-checks answer is the only
// refusal a `--waiver` may lift. Every other refusal (red check, failed run, missing/BLOCK receipt, unreadable answer)
// keeps its own words.
const NO_CHECKS = { code: 1, stdout: "", stderr: "no checks reported on the 'main' branch" } as const;
const WHY = "Actions is disabled on the fork; no check can run (Lee's ruling 2026-12-07)";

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

describe("lane merge CI waiver", () => {
  test("a waiver flips the no-checks refusal to a merge and records the reason on the receipt", async () => {
    const { w, d } = noChecksLane();
    const lines = await mergeLane(d, "alpha", { waiver: WHY });
    expect(lines.at(-1)).toBe(
      `MERGED lane/alpha head=${tipA.slice(0, 12)} repo=${repoName} pr=#7 ${url} checks=waived branch=deleted`,
    );
    const merged = mergeCalls(w);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.argv).toEqual(["pr", "merge", "7", "--repo", repoName, "--merge", "--match-head-commit", tipA]);
    expect(d.store.laneReceipt("alpha", tipA)?.waiver).toMatchObject({ text: WHY, pr: url });
    expect(d.store.laneReceipt("alpha", tipA)?.verdict).toBe("CLEAR");
    expect(outcomes(w)).toEqual(["merged_waived"]);
  });

  test("a waiver does not flip a red check", async () => {
    const { w, d } = noChecksLane({ checks: [{ name: "test", bucket: "fail" }] });
    await expect(mergeLane(d, "alpha", { waiver: WHY })).rejects.toThrow("checks not green: test=fail");
    expect(mergeCalls(w)).toHaveLength(0);
    expect(d.store.laneReceipt("alpha", tipA)?.waiver).toBeUndefined();
    expect(outcomes(w)).toEqual(["checks_red"]);
  });

  test("a waiver does not flip a failed or unreadable pull_request workflow run", async () => {
    const failed = noChecksLane({ runs: { status: "completed", conclusion: "failure" } });
    await expect(mergeLane(failed.d, "alpha", { waiver: WHY })).rejects.toThrow("ci=failure");
    expect(mergeCalls(failed.w)).toHaveLength(0);

    const unreadable = noChecksLane({ runs: "fail" });
    await expect(mergeLane(unreadable.d, "alpha", { waiver: WHY })).rejects.toThrow("could not be read: HTTP 403");
    expect(mergeCalls(unreadable.w)).toHaveLength(0);
  });

  test("a waiver does not flip a BLOCK receipt or a missing receipt", async () => {
    const blocked = laneFixture();
    receiptAt(blocked.d, tipA, "BLOCK");
    laneGh(blocked.w, { checks: NO_CHECKS, workflows: 1 });
    await expect(mergeLane(blocked.d, "alpha", { waiver: WHY })).rejects.toThrow("is BLOCK");
    expect(blocked.w.calls.some((call) => call.cmd === "gh")).toBe(false);

    const missing = laneFixture();
    laneGh(missing.w, { checks: NO_CHECKS, workflows: 1 });
    await expect(mergeLane(missing.d, "alpha", { waiver: WHY })).rejects.toThrow("no review receipt");
    expect(missing.w.calls.some((call) => call.cmd === "gh")).toBe(false);
  });

  test("an empty or whitespace-only --waiver is refused before any push", async () => {
    for (const blank of ["", "   ", "\t\n"]) {
      const { w, d } = noChecksLane();
      await expect(main(["merge", "alpha", "--waiver", blank], d)).rejects.toThrow("--waiver needs a reason text");
      expect(w.calls.some((call) => call.cmd === "git" && call.argv.includes("push"))).toBe(false);
    }
    const { d } = noChecksLane();
    await expect(main(["merge", "alpha", "--waiver"], d)).rejects.toThrow("--waiver needs a value");
  });

  test("the default path refuses a no-checks lane with the same words as before", async () => {
    const { w, d } = noChecksLane();
    const refused = await failure(mergeLane(d, "alpha"));
    expect((refused as Error).message).toBe(
      `MERGE_REFUSED lane alpha: PR #7 (${url}) is not ready: no checks reported but ${repoName} has 1 workflow(s); ` +
        "checks may not have registered; rerun dori merge alpha once checks and the workflow are green",
    );
    expect(mergeCalls(w)).toHaveLength(0);
    expect(d.store.laneReceipt("alpha", tipA)?.waiver).toBeUndefined();
    expect(outcomes(w)).toEqual(["checks_red"]);
  });

  test("dori merge <lane> --waiver <text> lands through the CLI", async () => {
    const { w, d } = noChecksLane();
    const landed = await captureIo(() => main(["merge", "alpha", "--waiver", WHY], d));
    expect(landed.code).toBe(0);
    expect(landed.out).toContain("checks=waived");
    expect(mergeCalls(w)).toHaveLength(1);
    expect(d.store.laneReceipt("alpha", tipA)?.waiver).toMatchObject({ text: WHY });
  });

  test("a waived landing is shown by dori status and dori review --list", async () => {
    const { d } = noChecksLane();
    await mergeLane(d, "alpha", { waiver: WHY });
    const shown = await captureIo(async () => {
      await status(d);
      return 0;
    });
    expect(shown.out.split("\n").find((line) => line.startsWith("alpha"))).toContain("review=waived");
    const listed = await captureIo(() => main(["review", "--list"], d));
    expect(listed.out).toContain("WAIVED lane alpha");
    expect(listed.out).toContain(WHY);
  });

  test("the PR form refuses --waiver instead of ignoring it", async () => {
    const { d } = laneFixture();
    await expect(main(["merge", "o/r#7", "--waiver", WHY], d)).rejects.toThrow("lane key");
  });
});
