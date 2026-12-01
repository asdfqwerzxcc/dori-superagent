/**
 * A device's static P-256 identity key and its id. The public half travels at pair time; the
 * private half never leaves the device. The id is the base64url SHA-256 of the RFC 7638
 * canonical public JWK, the same fingerprint pairbridge uses.
 */
import { encodeBase64Url } from "./base64url.ts";
import { Refusal } from "./refusal.ts";

export type DevicePublicKey = { kty: "EC"; crv: "P-256"; x: string; y: string };
export type DevicePrivateJwk = DevicePublicKey & { d: string };

const B64_32 = /^[A-Za-z0-9_-]{43}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const isDevicePublicKey = (v: unknown): v is DevicePublicKey =>
  isRecord(v) &&
  v["kty"] === "EC" &&
  v["crv"] === "P-256" &&
  typeof v["x"] === "string" &&
  B64_32.test(v["x"]) &&
  typeof v["y"] === "string" &&
  B64_32.test(v["y"]);

export const isDevicePrivateJwk = (v: unknown): v is DevicePrivateJwk =>
  isDevicePublicKey(v) &&
  typeof (v as Record<string, unknown>)["d"] === "string" &&
  B64_32.test((v as Record<string, unknown>)["d"] as string);

/** A public copy with only the four RFC 7638 members, so a private scalar can never ride along. */
export const devicePublicKeyFrom = (raw: unknown): DevicePublicKey => {
  if (!isDevicePublicKey(raw)) throw new Refusal("deviceKey must be a public P-256 JWK (kty EC, crv P-256, x, y)");
  return { kty: "EC", crv: "P-256", x: raw.x, y: raw.y };
};

export const devicePrivateKeyFrom = (raw: unknown): DevicePrivateJwk => {
  if (!isDevicePrivateJwk(raw)) throw new Refusal("the device private key must be a P-256 private JWK");
  return { kty: "EC", crv: "P-256", x: raw.x, y: raw.y, d: raw.d };
};

export const publicFromPrivate = (privateKey: DevicePrivateJwk): DevicePublicKey => ({
  kty: "EC",
  crv: "P-256",
  x: privateKey.x,
  y: privateKey.y,
});

export const newDeviceKey = async (): Promise<{
  deviceKey: DevicePublicKey;
  privateKey: DevicePrivateJwk;
}> => {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return {
    deviceKey: devicePublicKeyFrom(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    privateKey: devicePrivateKeyFrom(await crypto.subtle.exportKey("jwk", pair.privateKey)),
  };
};

const canonical = (deviceKey: DevicePublicKey): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(JSON.stringify({ crv: deviceKey.crv, kty: deviceKey.kty, x: deviceKey.x, y: deviceKey.y }));

export const deviceId = async (deviceKey: DevicePublicKey): Promise<string> =>
  encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", canonical(deviceKey))));
