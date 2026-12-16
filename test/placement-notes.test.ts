import { describe, expect, test } from "bun:test";
import { placementNotes } from "../src/supervisors/placement-notes.ts";

describe("supervisor placement notes", () => {
  test("fallback and panes_unavailable lines become the recorded reasons", () => {
    let writes = 0;
    const notes = placementNotes(() => {
      writes += 1;
    });
    notes.log("SUPERVISED ready units=duty");
    notes.log("SUPERVISED duty_pane_fallback reason=no duty process appeared");
    notes.log("SUPERVISED panes_unavailable runtime=hc reason=no shell headless=1");
    expect(notes.fallback("duty")).toBe("no duty process appeared");
    expect(notes.fallback("loop")).toBeUndefined();
    expect(notes.panesUnavailable()).toBe("runtime=hc reason=no shell headless=1");
    expect(writes).toBe(2);
    notes.clear("duty");
    expect(notes.fallback("duty")).toBeUndefined();
    expect(writes).toBe(3);
    notes.clear("duty");
    expect(writes).toBe(3);
  });
  test("a token in the raw fallback line is scrubbed", () => {
    const notes = placementNotes(() => {});
    notes.log("SUPERVISED duty_pane_fallback reason=DORI_DISCORD_TOKEN=secret-value timeout");
    expect(notes.fallback("duty")).toBe("DORI_DISCORD_TOKEN=<redacted> timeout");
  });
});
