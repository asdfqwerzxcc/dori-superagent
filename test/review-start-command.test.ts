import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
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

  test("a background review forwards review settings in the create argv and excludes a token", async () => {
    const previous = process.env["DORI_REVIEW_TIMEOUT_MS"];
    const previousIdle = process.env["DORI_REVIEW_IDLE_MS"];
    const previousToken = process.env["DORI_DISCORD_TOKEN"];
    const previousPrompts = process.env["DORI_PROMPTS_DIR"];
    const previousTrack = process.env["DO_NOT_TRACK"];
    process.env["DORI_REVIEW_TIMEOUT_MS"] = "1234";
    process.env["DORI_REVIEW_IDLE_MS"] = "5678";
    process.env["DORI_DISCORD_TOKEN"] = "secret-token";
    process.env["DORI_PROMPTS_DIR"] = "relative/prompts";
    process.env["DO_NOT_TRACK"] = "1";
    try {
      const { w, d } = setup();
      await startBackgroundReview(d, "o/r#7");
      const create = w.calls.find(
        (call) => call.cmd === "herdr" && call.argv[0] === "tab" && call.argv[1] === "create",
      );
      expect(create?.argv).toContain("DORI_REVIEW_TIMEOUT_MS=1234");
      expect(create?.argv).toContain("DORI_REVIEW_IDLE_MS=5678");
      expect(create?.argv).toContain(`DORI_PROMPTS_DIR=${resolve("relative/prompts")}`);
      expect(create?.argv).toContain("DO_NOT_TRACK=1");
      expect(create?.argv).toContain(`DORI_HOME=${resolve(d.store.root)}`);
      expect(create?.argv).not.toContain("DORI_DISCORD_TOKEN=secret-token");
    } finally {
      if (previous === undefined) delete process.env["DORI_REVIEW_TIMEOUT_MS"];
      else process.env["DORI_REVIEW_TIMEOUT_MS"] = previous;
      if (previousIdle === undefined) delete process.env["DORI_REVIEW_IDLE_MS"];
      else process.env["DORI_REVIEW_IDLE_MS"] = previousIdle;
      if (previousToken === undefined) delete process.env["DORI_DISCORD_TOKEN"];
      else process.env["DORI_DISCORD_TOKEN"] = previousToken;
      if (previousPrompts === undefined) delete process.env["DORI_PROMPTS_DIR"];
      else process.env["DORI_PROMPTS_DIR"] = previousPrompts;
      if (previousTrack === undefined) delete process.env["DO_NOT_TRACK"];
      else process.env["DO_NOT_TRACK"] = previousTrack;
    }
  });
});
