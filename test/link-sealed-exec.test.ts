import { afterEach, describe, expect, test } from "bun:test";
import { isExecFailure } from "../src/link-exec.ts";
import { buildExecRequest, execOnDevice, newRequestId } from "../src/link-exec-client.ts";
import { readAgentTokens } from "../src/link-tokens.ts";
import { readDevices } from "../src/link-store.ts";
import {
  bunFixtureAllow,
  cleanupRigs,
  cliPath,
  fixturePath,
  newRig,
  pairRig,
  postExec,
  writeAllow,
} from "./link-sealed-setup.ts";

afterEach(cleanupRigs);

const run = (home: string, name: string, argv: string[]) =>
  execOnDevice(home, name, {
    id: newRequestId(),
    command: process.execPath,
    argv: [fixturePath, ...argv],
  });

describe("sealed exec", () => {
  test("returns stdout, stderr and the remote exit code, and records both counters", async () => {
    const rig = newRig();
    const device = await pairRig(rig);
    writeAllow(rig.agentHome, bunFixtureAllow());
    const answer = await run(rig.clientHome, device.name, ["7", "hello", "boom"]);
    expect(isExecFailure(answer)).toBe(false);
    if (isExecFailure(answer)) return;
    expect(answer.exitCode).toBe(7);
    expect(answer.stdout).toBe("hello");
    expect(answer.stderr).toBe("boom");
    const saved = readDevices(rig.clientHome).devices[0];
    expect(saved?.sendCounter).toBe(1);
    expect(saved?.replyCounter).toBe(1);
    const token = readAgentTokens(rig.agentHome).tokens[0];
    expect(token?.lastCounter).toBe(1);
    expect(token?.replyCounter).toBe(1);
  });

  test("the CLI prints both streams and exits with the remote code", async () => {
    const rig = newRig();
    const device = await pairRig(rig);
    writeAllow(rig.agentHome, bunFixtureAllow());
    const cli = Bun.spawn(
      [process.execPath, cliPath, "exec", device.name, "--", process.execPath, fixturePath, "3", "out", "err"],
      {
        env: { ...process.env, DORI_HOME: rig.clientHome },
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      cli.exited,
      new Response(cli.stdout).text(),
      new Response(cli.stderr).text(),
    ]);
    expect(code).toBe(3);
    expect(stdout).toBe("out\n");
    expect(stderr).toBe("err\n");
  });

  test("a replayed counter is refused", async () => {
    const rig = newRig();
    const device = await pairRig(rig);
    writeAllow(rig.agentHome, bunFixtureAllow());
    const built = await buildExecRequest(device, {
      id: newRequestId(),
      command: process.execPath,
      argv: [fixturePath, "0", "once"],
    });
    const first = await postExec(rig, device.token, built.message);
    expect(first.status).toBe(200);
    const replay = await postExec(rig, device.token, built.message);
    expect(replay.status).toBe(409);
    expect(replay.body).toContain("replay");
  });

  test("a wrong key or a tampered tag is refused", async () => {
    const rig = newRig();
    const a = await pairRig(rig, "laptop");
    const b = await pairRig(rig, "desk");
    writeAllow(rig.agentHome, bunFixtureAllow());
    const built = await buildExecRequest(a, {
      id: newRequestId(),
      command: process.execPath,
      argv: [fixturePath, "0", "x"],
    });
    expect((await postExec(rig, b.token, built.message)).status).toBe(403);
    const tampered = {
      ...built.message,
      ciphertext: `${built.message.ciphertext[0] === "A" ? "B" : "A"}${built.message.ciphertext.slice(1)}`,
    };
    expect((await postExec(rig, a.token, tampered)).status).toBe(403);
  });

  test("a non-whitelisted command is refused without running", async () => {
    const rig = newRig();
    const device = await pairRig(rig);
    writeAllow(rig.agentHome, bunFixtureAllow());
    const answer = await execOnDevice(rig.clientHome, device.name, {
      id: newRequestId(),
      command: process.execPath,
      argv: ["-e", "process.exit(9)"],
    });
    expect(isExecFailure(answer)).toBe(true);
    if (!isExecFailure(answer)) return;
    expect(answer.error).toContain("command not allowed");
  });
});
