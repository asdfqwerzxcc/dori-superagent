import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type AgentServer, startAgent } from "../src/link-agent.ts";
import { type HttpAnswer, askAgent, pairDevice } from "../src/link-client.ts";
import type { ExecAllowEntry } from "../src/link-exec.ts";
import { issuePairCode, readDevices, withDevice, writeDevices } from "../src/link-store.ts";
import type { LinkStatus } from "../src/link-status.ts";

export const NOW = 1_700_000_000_000;
export const fixturePath = resolve(import.meta.dir, "fixtures/link-exec-run.ts");
export const cliPath = resolve(import.meta.dir, "../src/cli.ts");

const status: LinkStatus = {
  host: "box2",
  os: "win32",
  arch: "x64",
  cpuPct: 12,
  memFreePct: 44,
  load: null,
  uptimeSec: 5000,
  sessions: 3,
  doriVersion: "0.1.0",
  now: new Date(NOW).toISOString(),
};

export type Rig = { agentHome: string; clientHome: string; agent: AgentServer; url: string };
export const rigs: Rig[] = [];

export const newRig = (): Rig => {
  const agentHome = mkdtempSync(join(tmpdir(), "dori-agent-e2e-"));
  const clientHome = mkdtempSync(join(tmpdir(), "dori-client-e2e-"));
  const agent = startAgent({
    home: agentHome,
    host: "127.0.0.1",
    port: 0,
    hostname: "box2",
    now: () => NOW,
    status: async () => status,
    log: () => {},
  });
  const rig = { agentHome, clientHome, agent, url: agent.url.replace(/^https:\/\//, "") };
  rigs.push(rig);
  return rig;
};

export const cleanupRigs = (): void => {
  for (const rig of rigs.splice(0)) {
    rig.agent.server.stop(true);
    rmSync(rig.agentHome, { recursive: true, force: true });
    rmSync(rig.clientHome, { recursive: true, force: true });
  }
};

export const pinOf = (rig: Rig): { cert: string; fingerprint: string } => ({
  cert: rig.agent.cert.cert,
  fingerprint: rig.agent.cert.fingerprint,
});

export const postPair = (rig: Rig, body: unknown): Promise<HttpAnswer> =>
  askAgent(rig.url, pinOf(rig), { method: "POST", path: "/pair", body }, 5000);

export const postExec = (rig: Rig, token: string, body: unknown): Promise<HttpAnswer> =>
  askAgent(
    rig.url,
    pinOf(rig),
    {
      method: "POST",
      path: "/exec",
      body,
      headers: { authorization: `Bearer ${token}` },
    },
    5000,
  );

export const pairRig = async (rig: Rig, name = "laptop") => {
  const code = issuePairCode(rig.agentHome, { now: NOW });
  const paired = await pairDevice(rig.url, {
    code,
    expected: rig.agent.cert.fingerprint,
    name,
    now: NOW,
    timeoutMs: 5000,
  });
  writeDevices(rig.clientHome, withDevice(readDevices(rig.clientHome), paired.device));
  return paired.device;
};

export const writeAllow = (home: string, allow: ExecAllowEntry[]): void => {
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "link-exec.json"), JSON.stringify({ allow }));
};

export const bunFixtureAllow = (): ExecAllowEntry[] => [{ command: process.execPath, prefix: [fixturePath] }];
