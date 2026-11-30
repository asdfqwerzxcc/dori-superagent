import { describe, expect, test } from "bun:test";
import { paneShellFor, type PaneShell } from "../src/pane-shell.ts";
import { reviewWorkerCommand, startBackgroundReview } from "../src/review-start.ts";
import { setup } from "./harness-setup.ts";

/**
 * What the pane's shell does with a line: PowerShell reads a leading quoted word as a string literal and runs nothing,
 * so a quoted path is only a command after the `&` call operator. Returns the command word that would run.
 */
function typedCommand(shell: PaneShell, line: string): string {
  const first = line.split(" ")[0] ?? "";
  if (shell === "sh") return first;
  if (first.startsWith("'") || first.startsWith('"'))
    throw new Error(`PowerShell parses ${first} as a string literal, not a command`);
  if (!line.startsWith("& ")) throw new Error(`PowerShell needs the call operator before ${first}`);
  return first.slice(2);
}

describe("review worker command", () => {
  test("a Windows/pwsh host gets the call operator before the quoted executable", () => {
    const command = reviewWorkerCommand("C:\\bun\\bun.exe", "C:\\dori\\src\\cli.ts", "o/r#3", "job-1", "powershell");
    expect(command).toBe("& 'C:\\bun\\bun.exe' 'C:\\dori\\src\\cli.ts' 'review' 'o/r#3' '--job' 'job-1'");
    expect(() => typedCommand("powershell", command)).not.toThrow();
  });

  test("a POSIX host keeps the sh line", () => {
    const command = reviewWorkerCommand("/usr/bin/bun", "/dori/src/cli.ts", "o/r#3", "job-1", "sh");
    expect(command).toBe("'/usr/bin/bun' '/dori/src/cli.ts' 'review' 'o/r#3' '--job' 'job-1'");
    expect(() => typedCommand("sh", command)).not.toThrow();
  });

  test("a background review types a line its pane's shell accepts", async () => {
    const { w, d } = setup();
    const started = await startBackgroundReview(d, "o/r#7");
    const line = [...w.panes.values()]
      .flatMap((pane) => pane.ran)
      .find((command) => command.includes("--job") && command.includes(started.job.job));
    expect(line).toBeDefined();
    const shell = paneShellFor("herdr");
    expect(() => typedCommand(shell, line!)).not.toThrow();
    expect(line!.startsWith(shell === "powershell" ? "& '" : "'")).toBe(true);
  });

  test("a background review forwards DORI_REVIEW_TIMEOUT_MS to the worker pane", async () => {
    const previous = process.env["DORI_REVIEW_TIMEOUT_MS"];
    process.env["DORI_REVIEW_TIMEOUT_MS"] = "1234";
    try {
      const { w, d } = setup();
      await startBackgroundReview(d, "o/r#7");
      const create = w.calls.find(
        (call) => call.cmd === "herdr" && call.argv[0] === "tab" && call.argv[1] === "create",
      );
      expect(create?.argv).toContain("DORI_REVIEW_TIMEOUT_MS=1234");
      expect(create?.argv).toContain(`DORI_HOME=${d.store.root}`);
    } finally {
      if (previous === undefined) delete process.env["DORI_REVIEW_TIMEOUT_MS"];
      else process.env["DORI_REVIEW_TIMEOUT_MS"] = previous;
    }
  });
});
