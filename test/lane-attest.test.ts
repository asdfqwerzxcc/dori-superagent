import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { done, ready, startLane } from "../src/lanes.ts";
import { fakeGit, type Repo } from "./fake-git.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const base = "a".repeat(40);
const tip = "b".repeat(40);
const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";

async function world() {
  const s = setup();
  const repo: Repo = { head: base, mergeBase: base, diff, patchId: "0".repeat(40) };
  fakeGit(s.w, repo);
  await startLane(s.d, "fix-login", s.brief, { group: "w1" });
  await ready(s.d, "fix-login", "fixed", ["file:///fix-login"]);
  repo.head = tip;
  return s;
}

const review = (d: Parameters<typeof done>[0]) => captureIo(() => main(["review", "fix-login"], d));

describe("lane review receipt", () => {
  test("BLOCK is written, done refuses it, and a later CLEAR never replaces it", async () => {
    const { w, d } = await world();
    w.reviewer = () => ({ code: 0, stdout: "HIGH src/x.ts:1 bug\nVERDICT: BLOCK" });
    const blocked = await review(d);
    expect(blocked).toEqual({ code: 1, out: `REVIEW fix-login tip=${tip} self-check blocked` });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("BLOCK");
    await expect(done(d, "fix-login")).rejects.toThrow("is BLOCK");

    w.reviewer = () => ({ code: 0, stdout: "no findings\nVERDICT: CLEAR" });
    const kept = await review(d);
    expect(kept).toEqual({ code: 1, out: `REVIEW fix-login tip=${tip} self-check blocked` });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("BLOCK");
  });

  test("a lane with no commits cannot be reviewed", async () => {
    const { w, d, brief } = setup();
    fakeGit(w, { head: base, mergeBase: base, diff });
    await startLane(d, "empty", brief, { group: "w1" });
    await expect(main(["review", "empty"], d)).rejects.toThrow("nothing to review");
  });

  test("the command writes the receipt and closes the lane through done with no queue record", async () => {
    const { d } = await world();
    expect(await review(d)).toEqual({ code: 0, out: `REVIEW fix-login tip=${tip} self-check passed` });
    expect(d.store.laneReceipt("fix-login", tip)?.verdict).toBe("CLEAR");
    expect(await done(d, "fix-login")).toBeUndefined();
    expect(d.store.lane("fix-login")!.status).toBe("done");
  });
});
