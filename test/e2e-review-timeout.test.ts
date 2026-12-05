import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// A real foreground `dori review <PR>` process: a fake gh answers GitHub, and the configured hook sleeps past the
// deadline, so the CLI must exit non-zero with the reason and record BLOCK with the diff unverified.
const cli = resolve(import.meta.dir, "../src/cli.ts");
const head = "c".repeat(40);
const view = JSON.stringify({ headRefOid: head, title: "t", body: "b", headRefName: "main" });

test("CLI: a foreground review exits non-zero at the deadline and records BLOCK", async () => {
  const home = mkdtempSync(join(tmpdir(), "dori-review-timeout-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh\ncase "$1 $2" in\n"pr view") printf '%s\\n' '${view}' ;;\n"pr diff") printf 'diff --git a/x b/x\\n+line\\n' ;;\n*) exit 1 ;;\nesac\n`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(
    join(bin, "gh.cmd"),
    `@echo off\r\nif "%1 %2"=="pr view" (\r\n echo ${view}\r\n exit /b 0\r\n)\r\nif "%1 %2"=="pr diff" (\r\n echo diff --git a/x b/x\r\n echo +line\r\n exit /b 0\r\n)\r\nexit /b 1\r\n`,
  );
  const hook = [process.execPath, "-e", "setInterval(()=>0,1000)"];
  writeFileSync(join(home, "config.json"), JSON.stringify({ hooks: { reviewCommand: hook } }));
  const sep = process.platform === "win32" ? ";" : ":";
  const env = {
    ...process.env,
    DORI_HOME: home,
    DORI_TELEMETRY: "0",
    DORI_REVIEW_TIMEOUT_MS: "2000",
    PATH: `${bin}${sep}${process.env["PATH"] ?? ""}`,
  };
  const run = async (...argv: string[]) => {
    const proc = Bun.spawn([process.execPath, cli, ...argv], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out, err, code };
  };

  const reviewRun = await run("review", "o/r#124");
  expect(reviewRun.code).toBe(1);
  expect(reviewRun.err).toContain("timed out");
  expect(reviewRun.err).toContain("recorded BLOCK");
  const receipts = readdirSync(join(home, "receipts")).filter((name) => name.endsWith(".json"));
  expect(receipts).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(home, "receipts", receipts[0]!), "utf8"))).toMatchObject({
    verdict: "BLOCK",
    sha: head,
  });

  const merge = await run("merge", "o/r#124", "--dry-run");
  expect(merge.code).toBe(2);
  expect(merge.err).toContain(`MERGE_REFUSED review at ${head.slice(0, 12)} is BLOCK`);
});
