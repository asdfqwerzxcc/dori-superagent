import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { pairDevice } from "../src/link-client.ts";
import { buildExecRequest, execOnDevice, newRequestId } from "../src/link-exec-client.ts";
import { agentSealKeyPath, readAgentSealKey } from "../src/link-seal-store.ts";
import { newToken } from "../src/link-pair.ts";
import { issueAgentToken, readAgentTokens } from "../src/link-tokens.ts";
import { issuePairCode, readDevices, withDevice, writeDevices } from "../src/link-store.ts";
import {
  NOW,
  bunFixtureAllow,
  cleanupRigs,
  cliPath,
  fixturePath,
  newRig,
  pairRig,
  postExec,
  postPair,
  writeAllow,
} from "./link-sealed-setup.ts";

afterEach(cleanupRigs);

describe("sealed pair", () => {
  test("the pair carries both public keys and the salt, and both sides store them", async () => {
    const rig = newRig();
    const device = await pairRig(rig);
    expect(device.deviceKey?.kty).toBe("EC");
    expect(device.devicePrivateKey?.d).toBeTruthy();
    expect(device.e2eeSalt).toHaveLength(43);
    expect(device.devicePrivateKey?.x).not.toBe(device.deviceKey?.x);
    const agentKey = readAgentSealKey(rig.agentHome);
    expect(agentKey?.deviceKey).toEqual(device.deviceKey);
    expect(agentKey?.privateKey.x).toBe(device.deviceKey?.x);
    expect(readFileSync(agentSealKeyPath(rig.agentHome), "utf8")).toContain(agentKey!.privateKey.d);
    const tokens = readAgentTokens(rig.agentHome).tokens;
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.deviceKey?.x).toBe(device.devicePrivateKey?.x);
    expect(tokens[0]?.e2eeSalt).toBe(device.e2eeSalt);
  });

  test("a pair without keys is refused and leaves the code usable", async () => {
    const rig = newRig();
    const code = issuePairCode(rig.agentHome, { now: NOW });
    expect((await postPair(rig, { code })).status).toBe(400);
    expect((await postPair(rig, { code, e2eeSalt: "x" })).status).toBe(400);
    const paired = await pairDevice(rig.url, {
      code,
      expected: rig.agent.cert.fingerprint,
      name: "laptop",
      now: NOW,
      timeoutMs: 5000,
    });
    writeDevices(rig.clientHome, withDevice(readDevices(rig.clientHome), paired.device));
    expect(paired.device.name).toBe("laptop");
  });

  test("/exec refuses an unknown token and a device with no key", async () => {
    const rig = newRig();
    await pairRig(rig);
    const dummy = { v: 1, counter: 1, nonce: "AQIDBAUGBwgJCgsM", ciphertext: "A".repeat(22) };
    expect((await postExec(rig, "unknown-token", dummy)).status).toBe(401);
    const legacy = newToken();
    issueAgentToken(rig.agentHome, "legacy", legacy, NOW);
    const answer = await postExec(rig, legacy, dummy);
    expect(answer.status).toBe(403);
    expect(answer.body).toContain("no E2EE key");
  });

  test("the client refuses to exec on a device with no stored seal key", async () => {
    const rig = newRig();
    const device = await pairRig(rig);
    writeAllow(rig.agentHome, bunFixtureAllow());
    const bare = { ...device };
    delete bare.deviceKey;
    delete bare.e2eeSalt;
    delete bare.devicePrivateKey;
    writeDevices(rig.clientHome, { devices: [bare] });
    await expect(
      execOnDevice(rig.clientHome, bare.name, {
        id: newRequestId(),
        command: process.execPath,
        argv: [fixturePath],
      }),
    ).rejects.toThrow("no seal key");
  });

  test("the request body is only a sealed message, never the command", async () => {
    const rig = newRig();
    const device = await pairRig(rig);
    const built = await buildExecRequest(device, {
      id: "request-1",
      command: process.execPath,
      argv: [fixturePath, "7", "SECRET_7f3a"],
    });
    const body = JSON.stringify(built.message);
    expect(Object.keys(built.message).sort()).toEqual(["ciphertext", "counter", "nonce", "v"]);
    expect(body).not.toContain("SECRET_7f3a");
    expect(body).not.toContain(fixturePath);
    expect(body).not.toContain("request-1");
    expect(built.counter).toBe(1);
  });

  test("dori devices shows the seal state", async () => {
    const rig = newRig();
    const device = await pairRig(rig);
    const cli = Bun.spawn([process.execPath, cliPath, "devices"], {
      env: { ...process.env, DORI_HOME: rig.clientHome },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [code, out] = await Promise.all([cli.exited, new Response(cli.stdout).text()]);
    expect(code).toBe(0);
    expect(out).toContain("SEAL");
    expect(out).toContain("key last=0");
    expect(out).toContain(device.name);
  });
});
