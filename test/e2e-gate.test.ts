import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./temp-registry.ts";

// Real CLI processes on a temporary DORI_HOME with a fake gh: the gate reads receipts the CLI wrote, and the only
// non-session review path (--attest) is exercised end to end. A review *session* needs herdr and a model, so the
// session path and its clear-on-start rule are covered by test/gate-receipt.test.ts and test/review-supervise.test.ts.
// The fake gh is a POSIX shell script, so the win32 job skips these like the other e2e files.
const cli = resolve(import.meta.dir, "../src/cli.ts");
const head = "c".repeat(40);

function script(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

test.skipIf(process.platform === "win32")(
  "CLI: attest writes the receipt merge trusts, BLOCK refuses it, and the removed review flags are refused",
  async () => {
    const home = tempDir("dori-gate-e2e-");
    const bin = join(home, "bin");
    mkdirSync(bin);
    script(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
"pr view") printf '{"headRefOid":"%s"}\\n' "$GH_HEAD" ;;
"pr checks") printf '[{"name":"ci","bucket":"pass"}]\\n' ;;
"pr merge") exit 0 ;;
"api "*) printf '{"total_count":0,"workflow_runs":[]}\\n' ;;
*) exit 1 ;;
esac
`,
    );
    const env = {
      ...process.env,
      DORI_HOME: home,
      DORI_TELEMETRY: "0",
      GH_HEAD: head,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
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
    const receipts = () => readdirSync(join(home, "receipts"));
    const merge = async () => {
      const r = await run("merge", "o/r#123", "--dry-run");
      return { code: r.code, message: r.out.trim() || r.err.trim() };
    };

    expect(await merge()).toEqual({
      code: 2,
      message: expect.stringContaining(`MERGE_REFUSED no review receipt at head ${head.slice(0, 12)}`),
    });

    const attested = await run(
      "review",
      "o/r#123",
      "--attest",
      "--verdict",
      "CLEAR",
      "--reviewer",
      "reviewer-session",
      "--evidence",
      "file:///review.txt",
    );
    expect(attested.code).toBe(0);
    expect(attested.out).toContain(`ATTESTED o/r#123 head=${head} verdict=CLEAR`);
    expect(receipts().filter((n) => n.endsWith(".json"))).toHaveLength(1);
    expect(await merge()).toEqual({ code: 0, message: `MERGE_OK o/r#123 head=${head} (dry run)` });

    const blocked = await run(
      "review",
      "o/r#123",
      "--attest",
      "--verdict",
      "BLOCK",
      "--reviewer",
      "reviewer-session",
      "--evidence",
      "file:///review.txt",
    );
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain("verdict=BLOCK");
    expect(await merge()).toEqual({
      code: 2,
      message: expect.stringContaining(`MERGE_REFUSED review at ${head.slice(0, 12)} is BLOCK`),
    });

    for (const flag of ["--background", "--job", "--legacy-kill"]) {
      const removed = await run("review", "o/r#123", flag);
      expect(removed.code).toBe(2);
      expect(removed.err).toContain(`${flag} was replaced`);
    }
  },
);
