import { existsSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./json-file.ts";
import {
  type DevicePrivateJwk,
  type DevicePublicKey,
  devicePrivateKeyFrom,
  devicePublicKeyFrom,
  newDeviceKey,
} from "./link-seal.ts";
import { Refusal } from "./refusal.ts";
import { writeSecret } from "./secret-file.ts";

export type AgentSealKey = { deviceKey: DevicePublicKey; privateKey: DevicePrivateJwk };

export const agentSealKeyPath = (home: string): string => join(home, "state", "agent-e2ee.json");

const parse = (raw: unknown, path: string): AgentSealKey => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Refusal(`${path} must be an object`);
  const record = raw as Record<string, unknown>;
  const deviceKey = devicePublicKeyFrom(record["deviceKey"]);
  const privateKey = devicePrivateKeyFrom(record["privateKey"]);
  if (privateKey.x !== deviceKey.x || privateKey.y !== deviceKey.y)
    throw new Refusal(`${path}: privateKey does not match deviceKey`);
  return { deviceKey, privateKey };
};

export const readAgentSealKey = (home: string): AgentSealKey | undefined => {
  const path = agentSealKeyPath(home);
  if (!existsSync(path)) return undefined;
  try {
    return parse(readJson<unknown>(path), path);
  } catch (e) {
    throw e instanceof Refusal ? new Refusal(`${path}: ${e.message}`) : new Refusal(`${path}: ${String(e)}`);
  }
};

export const ensureAgentSealKey = async (home: string): Promise<AgentSealKey> => {
  const existing = readAgentSealKey(home);
  if (existing !== undefined) return existing;
  const created = await newDeviceKey();
  writeSecret(agentSealKeyPath(home), { deviceKey: created.deviceKey, privateKey: created.privateKey });
  return created;
};
