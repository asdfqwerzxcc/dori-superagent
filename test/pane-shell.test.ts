import { describe, expect, test } from "bun:test";
import { laneCommand, paneCommand, paneShellFor } from "../src/pane-shell.ts";
import { reviewWorkerCommand } from "../src/review-start.ts";

describe("paneShellFor", () => {
  test("win32 + hc panes run PowerShell, like herdr", () => {
    expect(paneShellFor("hc", "win32")).toBe("powershell");
  });

  test("win32 + herdr panes keep running PowerShell", () => {
    expect(paneShellFor("herdr", "win32")).toBe("powershell");
  });

  test("non-win32 panes keep running sh", () => {
    expect(paneShellFor("hc", "linux")).toBe("sh");
    expect(paneShellFor("herdr", "linux")).toBe("sh");
    expect(paneShellFor("hc", "darwin")).toBe("sh");
  });
});

describe("review pane command on hc/Windows", () => {
  test("paneCommand via paneShellFor('hc') starts with the PowerShell call operator", () => {
    const command = paneCommand("C:\\Users\\USER\\.bun\\bin\\bun.exe", ["review"], paneShellFor("hc", "win32"));
    expect(command.startsWith("& ")).toBe(true);
    expect(command).toBe("& 'C:\\Users\\USER\\.bun\\bin\\bun.exe' 'review'");
  });

  test("review-start path produces a `& '...bun.exe' ...` line for hc on win32", () => {
    const shell = paneShellFor("hc", "win32");
    const command = reviewWorkerCommand(
      "C:\\Users\\USER\\.bun\\bin\\bun.exe",
      "C:\\Users\\USER\\.dori\\src\\src\\cli.ts",
      "o/r#3",
      "job-1",
      shell,
    );
    expect(command.startsWith("& '")).toBe(true);
    expect(command).toBe(
      "& 'C:\\Users\\USER\\.bun\\bin\\bun.exe' 'C:\\Users\\USER\\.dori\\src\\src\\cli.ts' 'review' 'o/r#3' '--job' 'job-1'",
    );
  });
});

describe("laneCommand", () => {
  test("PowerShell takes the call operator, doubles an apostrophe, and keeps a multi-line argument on one line", () => {
    expect(laneCommand("omo", ["it's"], "powershell")).toBe("& 'omo' 'it''s'");
    expect(laneCommand("omo", ["one\ntwo", "--model", "m/x"], "powershell")).toBe(
      "& 'omo' (@('one','two') -join [char]10) '--model' 'm/x'",
    );
  });

  test("sh keeps the command name bare and quote-escapes every argument", () => {
    expect(laneCommand("omo", ["it's", "--model", "m/x"], "sh")).toBe("omo 'it'\\''s' '--model' 'm/x'");
  });
});
