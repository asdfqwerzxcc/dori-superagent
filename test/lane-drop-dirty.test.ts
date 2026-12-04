import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { done, startLane } from "../src/lanes.ts";
import { gitCalls, laneWorld, tip, wtPath } from "./lane-worktree-setup.ts";

describe("done --drop preflight", () => {
  test("a dirty worktree refuses the drop before it closes the pane, and names the files", async () => {
    const { w, d, brief } = laneWorld({ worktreeHead: tip, dirty: " M src/x.ts\n?? notes.txt\n" });
    const lane = await startLane(d, "dirty-drop", brief, { group: "w1" });
    // The fake git reports the tree; the drop preflight only checks a worktree that is still on disk.
    mkdirSync(wtPath(d, "dirty-drop"), { recursive: true });

    const failure: unknown = await done(d, "dirty-drop", { drop: "abandoned" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("uncommitted changes");
    expect((failure as Error).message).toContain("M src/x.ts");
    expect((failure as Error).message).toContain("?? notes.txt");
    expect(d.store.lane("dirty-drop")!.status).toBe("working");
    expect(w.panes.has(lane.paneId)).toBe(true);
    expect(w.calls.map((c) => c.argv.join(" "))).not.toContain(`pane close ${lane.paneId}`);
    const gits = gitCalls(w);
    expect(gits).toContain(`-C ${wtPath(d, "dirty-drop")} status --porcelain`);
    expect(gits).not.toContain(`-C /repo worktree remove ${wtPath(d, "dirty-drop")}`);
    expect(gits).not.toContain("-C /repo branch -D lane/dirty-drop");
  });
});
