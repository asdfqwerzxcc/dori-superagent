import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { pidAlive } from "../src/process-identity.ts";

const fixture = join(import.meta.dir, "fixtures", "signal-review.ts");

async function waitForExit(pid: number): Promise<void> {
  for (let i = 0; i < 40 && pidAlive(pid); i++) await Bun.sleep(50);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`the ${signal} handler stops the reviewer tree`, async () => {
    const child = spawn(process.execPath, [fixture, signal], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
    });
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    const reviewer = Number(/REVIEWER=(\d+)/.exec(out)?.[1]);
    const grandchild = Number(/CHILD=(\d+)/.exec(out)?.[1]);
    expect(Number.isInteger(reviewer)).toBe(true);
    expect(Number.isInteger(grandchild)).toBe(true);
    await waitForExit(reviewer);
    await waitForExit(grandchild);
    expect(pidAlive(reviewer)).toBe(false);
    expect(pidAlive(grandchild)).toBe(false);
  }, 15_000);
}
