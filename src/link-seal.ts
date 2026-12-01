/**
 * Sealed messages for the dori pair link, following the pairbridge #5/#6 contract shape:
 * static ECDH over P-256, HKDF-SHA256 into one AES-256-GCM key per direction, and a
 * `SealedMessage { v, counter, nonce, ciphertext }` whose header is authenticated.
 *
 * This is dori's own small module, not a pairbridge dependency. The HKDF info and AEAD
 * additional data are the pairbridge arrays, byte for byte; the session id is dori's own
 * `dori-link-v1:<A>:<B>` where A and B are the two device ids in lexicographic order.
 */
import { decodeBase64Url, encodeBase64Url } from "./base64url.ts";
import { type DevicePrivateJwk, type DevicePublicKey, deviceId } from "./link-device-key.ts";
import { Refusal } from "./refusal.ts";

export { decodeBase64Url, encodeBase64Url } from "./base64url.ts";
export {
  type DevicePrivateJwk,
  type DevicePublicKey,
  deviceId,
  devicePrivateKeyFrom,
  devicePublicKeyFrom,
  isDevicePublicKey,
  newDeviceKey,
  publicFromPrivate,
} from "./link-device-key.ts";

export const E2EE_VERSION = 1;
export const E2EE_LABEL = "pairbridge-e2ee-v1";
export const SALT_BYTES = 32;
export const NONCE_BYTES = 12;
export const KEY_BYTES = 32;
export const TAG_BITS = 128;

export type SealedMessage = {
  v: typeof E2EE_VERSION;
  counter: number;
  nonce: string;
  ciphertext: string;
};
export type E2eePeer = { deviceKey: DevicePublicKey };
export type E2eeLocal = E2eePeer & { privateKey: DevicePrivateJwk };
export type SealSession = {
  sessionId: string;
  localId: string;
  peerId: string;
  sendKey: CryptoKey;
  receiveKey: CryptoKey;
};

const B64_32 = /^[A-Za-z0-9_-]{43}$/;
const B64_12 = /^[A-Za-z0-9_-]{16}$/;
const B64_CIPHERTEXT = /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2,3})?$/;
const CIPHERTEXT_MIN = 22;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const isE2eeSalt = (v: unknown): v is string => typeof v === "string" && B64_32.test(v);

export const newSalt = (): string => encodeBase64Url(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));

export const isSealedMessage = (v: unknown): v is SealedMessage => {
  if (!isRecord(v) || v["v"] !== E2EE_VERSION) return false;
  const counter = v["counter"];
  if (typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 1) return false;
  const nonce = v["nonce"];
  if (typeof nonce !== "string" || !B64_12.test(nonce)) return false;
  const ciphertext = v["ciphertext"];
  return typeof ciphertext === "string" && ciphertext.length >= CIPHERTEXT_MIN && B64_CIPHERTEXT.test(ciphertext);
};

export const parseSealedMessage = (raw: unknown): SealedMessage => {
  if (!isSealedMessage(raw))
    throw new Refusal("the sealed message must be { v: 1, counter >= 1, 12-byte nonce, ciphertext }");
  return { v: E2EE_VERSION, counter: raw.counter, nonce: raw.nonce, ciphertext: raw.ciphertext };
};

export const pairSessionId = (left: string, right: string): string => {
  const [first, second] = left <= right ? [left, right] : [right, left];
  return `dori-link-v1:${first}:${second}`;
};

const infoBytes = (parts: readonly (string | number)[]): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(JSON.stringify([E2EE_LABEL, ...parts]));

const keyInfo = (sessionId: string, senderId: string, recipientId: string): Uint8Array<ArrayBuffer> =>
  infoBytes(["key", sessionId, senderId, recipientId]);

const messageAad = (
  sessionId: string,
  senderId: string,
  recipientId: string,
  counter: number,
): Uint8Array<ArrayBuffer> => infoBytes(["message", sessionId, E2EE_VERSION, senderId, recipientId, counter]);

const assertLocalKey = (local: E2eeLocal): void => {
  if (local.privateKey.x !== local.deviceKey.x || local.privateKey.y !== local.deviceKey.y)
    throw new Refusal("the local private key does not match its public deviceKey");
};

const deriveShared = async (local: E2eeLocal, peer: E2eePeer): Promise<Uint8Array<ArrayBuffer>> => {
  assertLocalKey(local);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    local.privateKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    peer.deviceKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256));
};

const directionKey = async (
  shared: Uint8Array<ArrayBuffer>,
  salt: string,
  info: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> => {
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: decodeBase64Url(salt), info },
    hkdf,
    KEY_BYTES * 8,
  );
  return crypto.subtle.importKey("raw", new Uint8Array(bits), { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
};

/**
 * Both directions from one agreement. A and B are the two device ids in lexicographic order;
 * `send` seals local -> peer and `receive` opens peer -> local, so the two keys differ and a
 * message cannot be reflected back to its sender.
 */
export const deriveSealSession = async (local: E2eeLocal, peer: E2eePeer, salt: string): Promise<SealSession> => {
  if (!isE2eeSalt(salt)) throw new Refusal("e2eeSalt must be 32 base64url bytes");
  const localId = await deviceId(local.deviceKey);
  const peerId = await deviceId(peer.deviceKey);
  if (localId === peerId) throw new Refusal("a device cannot derive a session with itself");
  const sessionId = pairSessionId(localId, peerId);
  const shared = await deriveShared(local, peer);
  const [sendKey, receiveKey] = await Promise.all([
    directionKey(shared, salt, keyInfo(sessionId, localId, peerId)),
    directionKey(shared, salt, keyInfo(sessionId, peerId, localId)),
  ]);
  return { sessionId, localId, peerId, sendKey, receiveKey };
};

export type SealInput = {
  sessionId: string;
  senderId: string;
  recipientId: string;
  counter: number;
  plaintext: string;
};

export const sealMessage = async (key: CryptoKey, input: SealInput): Promise<SealedMessage> => {
  if (!Number.isSafeInteger(input.counter) || input.counter < 1)
    throw new Refusal("the sealed counter must be a positive safe integer");
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce,
      additionalData: messageAad(input.sessionId, input.senderId, input.recipientId, input.counter),
      tagLength: TAG_BITS,
    },
    key,
    new TextEncoder().encode(input.plaintext),
  );
  return {
    v: E2EE_VERSION,
    counter: input.counter,
    nonce: encodeBase64Url(nonce),
    ciphertext: encodeBase64Url(new Uint8Array(ciphertext)),
  };
};

export type OpenInput = {
  sessionId: string;
  senderId: string;
  recipientId: string;
  lastCounter?: number;
  message: SealedMessage;
};

export const openMessage = async (key: CryptoKey, input: OpenInput): Promise<string> => {
  const message = parseSealedMessage(input.message);
  const last = input.lastCounter ?? 0;
  if (!Number.isSafeInteger(last) || last < 0)
    throw new Refusal("the last seen counter must be a non-negative integer");
  if (message.counter <= last)
    throw new Refusal(`sealed counter ${message.counter} is not greater than the last seen ${last}: replay refused`);
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: decodeBase64Url(message.nonce),
        additionalData: messageAad(input.sessionId, input.senderId, input.recipientId, message.counter),
        tagLength: TAG_BITS,
      },
      key,
      decodeBase64Url(message.ciphertext),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new Refusal("sealed message failed authentication: wrong key, direction, session or tampered bytes");
  }
};
