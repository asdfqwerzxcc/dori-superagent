import { existsSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./json-file.ts";
import { type DevicePublicKey, devicePublicKeyFrom } from "./link-device-key.ts";
import { tokenHash, tokenMatches } from "./link-pair.ts";
import { isE2eeSalt } from "./link-seal.ts";
import { Refusal } from "./refusal.ts";
import { writeSecret } from "./secret-file.ts";

export type AgentToken = {
  name: string;
  hash: string;
  issuedAt: number;
  deviceKey?: DevicePublicKey;
  e2eeSalt?: string;
  lastCounter?: number;
  replyCounter?: number;
};
export type AgentTokens = { tokens: AgentToken[] };

export const agentTokensPath = (home: string): string => join(home, "state", "agent-tokens.json");

const queues = new Map<string, Promise<unknown>>();

/** One writer at a time per home: exec counters and pair issuance share agent-tokens.json. */
export const withTokenLock = async <T>(home: string, fn: () => Promise<T>): Promise<T> => {
  const previous = queues.get(home) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  queues.set(
    home,
    next.catch(() => undefined),
  );
  return next;
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const text = (v: unknown, at: string): string => {
  if (typeof v !== "string" || v.trim() === "") throw new Refusal(`${at} must be a non-empty string`);
  return v;
};

const finite = (v: unknown, at: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Refusal(`${at} must be a finite number`);
  return v;
};

const sealKey = (v: unknown, at: string): DevicePublicKey | undefined => {
  if (v === undefined) return undefined;
  try {
    return devicePublicKeyFrom(v);
  } catch {
    throw new Refusal(`${at} must be a public P-256 JWK`);
  }
};

const sealSalt = (v: unknown, at: string): string | undefined => {
  if (v === undefined) return undefined;
  if (!isE2eeSalt(v)) throw new Refusal(`${at} must be 32 base64url bytes`);
  return v;
};

const sealCounter = (v: unknown, at: string): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
    throw new Refusal(`${at} must be a non-negative integer`);
  return v;
};

const parseAgentTokens = (raw: unknown): AgentTokens => {
  if (!isRecord(raw) || !Array.isArray(raw["tokens"]))
    throw new Refusal("agent-tokens.json must be an object with a tokens array");
  return {
    tokens: raw["tokens"].map((t, i) => {
      if (!isRecord(t)) throw new Refusal(`tokens[${i}] must be an object`);
      const hash = text(t["hash"], `tokens[${i}].hash`);
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Refusal(`tokens[${i}].hash must be a sha256 hex digest`);
      const deviceKey = sealKey(t["deviceKey"], `tokens[${i}].deviceKey`);
      const e2eeSalt = sealSalt(t["e2eeSalt"], `tokens[${i}].e2eeSalt`);
      const lastCounter = sealCounter(t["lastCounter"], `tokens[${i}].lastCounter`);
      const replyCounter = sealCounter(t["replyCounter"], `tokens[${i}].replyCounter`);
      return {
        name: text(t["name"], `tokens[${i}].name`),
        hash,
        issuedAt: finite(t["issuedAt"], `tokens[${i}].issuedAt`),
        ...(deviceKey === undefined ? {} : { deviceKey }),
        ...(e2eeSalt === undefined ? {} : { e2eeSalt }),
        ...(lastCounter === undefined ? {} : { lastCounter }),
        ...(replyCounter === undefined ? {} : { replyCounter }),
      };
    }),
  };
};

export const readAgentTokens = (home: string): AgentTokens => {
  const path = agentTokensPath(home);
  if (!existsSync(path)) return { tokens: [] };
  try {
    return parseAgentTokens(readJson<unknown>(path));
  } catch (e) {
    throw e instanceof Refusal ? new Refusal(`${path}: ${e.message}`) : new Refusal(`${path}: ${message(e)}`);
  }
};

/** The agent keeps only the digest: a copy of agent-tokens.json never authenticates anyone. */
export const issueAgentToken = (
  home: string,
  name: string,
  token: string,
  now: number,
  seal?: { deviceKey: DevicePublicKey; e2eeSalt: string },
): void => {
  const config = readAgentTokens(home);
  writeSecret(agentTokensPath(home), {
    tokens: [
      ...config.tokens.filter((t) => t.name !== name),
      {
        name,
        hash: tokenHash(token),
        issuedAt: now,
        ...(seal === undefined ? {} : { deviceKey: seal.deviceKey, e2eeSalt: seal.e2eeSalt }),
      },
    ],
  });
};

export const writeAgentTokens = (home: string, config: AgentTokens): void => writeSecret(agentTokensPath(home), config);

export const agentTokenHashes = (home: string): string[] => readAgentTokens(home).tokens.map((t) => t.hash);

export const authorizeAgentToken = (home: string, token: string): boolean =>
  tokenMatches(agentTokenHashes(home), token);

export const findAgentToken = (config: AgentTokens, token: string): AgentToken | undefined =>
  config.tokens.find((t) => tokenMatches([t.hash], token));
