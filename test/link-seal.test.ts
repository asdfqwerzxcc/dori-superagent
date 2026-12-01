import { describe, expect, test } from "bun:test";
import {
  type SealSession,
  type SealedMessage,
  decodeBase64Url,
  deriveSealSession,
  deviceId,
  devicePublicKeyFrom,
  encodeBase64Url,
  isDevicePublicKey,
  isE2eeSalt,
  isSealedMessage,
  newDeviceKey,
  newSalt,
  openMessage,
  pairSessionId,
  parseSealedMessage,
  publicFromPrivate,
  sealMessage,
} from "../src/link-seal.ts";
import { Refusal } from "../src/refusal.ts";

const salt = newSalt();

const makePair = async () => {
  const a = await newDeviceKey();
  const b = await newDeviceKey();
  const sa = await deriveSealSession(
    { deviceKey: a.deviceKey, privateKey: a.privateKey },
    { deviceKey: b.deviceKey },
    salt,
  );
  const sb = await deriveSealSession(
    { deviceKey: b.deviceKey, privateKey: b.privateKey },
    { deviceKey: a.deviceKey },
    salt,
  );
  return { a, b, sa, sb };
};

const seal = (session: SealSession, counter: number, plaintext: string) =>
  sealMessage(session.sendKey, {
    sessionId: session.sessionId,
    senderId: session.localId,
    recipientId: session.peerId,
    counter,
    plaintext,
  });

const open = (session: SealSession, message: SealedMessage, lastCounter = 0) =>
  openMessage(session.receiveKey, {
    sessionId: session.sessionId,
    senderId: session.peerId,
    recipientId: session.localId,
    lastCounter,
    message,
  });

describe("seal session", () => {
  test("both sides derive the same directional session from the two public keys", async () => {
    const { a, b, sa, sb } = await makePair();
    expect(sa.sessionId).toBe(sb.sessionId);
    expect(sa.localId).toBe(sb.peerId);
    expect(sa.peerId).toBe(sb.localId);
    expect(sa.sessionId).toBe(pairSessionId(sa.localId, sa.peerId));
    expect(await deviceId(a.deviceKey)).toBe(sa.localId);
    expect(await deviceId(b.deviceKey)).toBe(sa.peerId);
    expect(sa.localId).not.toBe(sa.peerId);
    expect(publicFromPrivate(a.privateKey)).toEqual(a.deviceKey);
  });

  test("each direction opens on the other side and a message cannot be reflected", async () => {
    const { sa, sb } = await makePair();
    const ab = await seal(sa, 1, "a to b");
    expect(await open(sb, ab)).toBe("a to b");
    const ba = await seal(sb, 1, "b to a");
    expect(await open(sa, ba)).toBe("b to a");
    await expect(open(sa, ab)).rejects.toThrow("failed authentication");
    await expect(
      openMessage(sb.receiveKey, {
        sessionId: sb.sessionId,
        senderId: sb.localId,
        recipientId: sb.peerId,
        lastCounter: 0,
        message: ab,
      }),
    ).rejects.toThrow("failed authentication");
  });

  test("the counter must be strictly greater than the last seen", async () => {
    const { sa, sb } = await makePair();
    const first = await seal(sa, 1, "one");
    const second = await seal(sa, 2, "two");
    expect(await open(sb, first, 0)).toBe("one");
    await expect(open(sb, first, 1)).rejects.toThrow("replay refused");
    expect(await open(sb, second, 1)).toBe("two");
    await expect(open(sb, second, 2)).rejects.toThrow("replay refused");
  });

  test("tampered bytes and a wrong key fail authentication", async () => {
    const { b, sa, sb } = await makePair();
    const message = await seal(sa, 1, "secret");
    const flip = (text: string): string => `${text[0] === "A" ? "B" : "A"}${text.slice(1)}`;
    await expect(open(sb, { ...message, ciphertext: flip(message.ciphertext) })).rejects.toThrow(
      "failed authentication",
    );
    await expect(open(sb, { ...message, nonce: flip(message.nonce) })).rejects.toThrow("failed authentication");
    const other = await newDeviceKey();
    const stranger = await deriveSealSession(
      { deviceKey: other.deviceKey, privateKey: other.privateKey },
      { deviceKey: b.deviceKey },
      salt,
    );
    await expect(open(stranger, message)).rejects.toThrow("failed authentication");
  });

  test("a malformed sealed message is refused before any crypto", () => {
    expect(isSealedMessage(null)).toBe(false);
    expect(isSealedMessage({ v: 2, counter: 1, nonce: "A".repeat(16), ciphertext: "A".repeat(22) })).toBe(false);
    expect(isSealedMessage({ v: 1, counter: 0, nonce: "A".repeat(16), ciphertext: "A".repeat(22) })).toBe(false);
    expect(isSealedMessage({ v: 1, counter: 1, nonce: "A".repeat(15), ciphertext: "A".repeat(22) })).toBe(false);
    expect(isSealedMessage({ v: 1, counter: 1, nonce: "A".repeat(16), ciphertext: "A".repeat(21) })).toBe(false);
    expect(() => parseSealedMessage({ v: 1 })).toThrow(Refusal);
  });

  test("key and salt shapes are validated, and a public copy never carries d", async () => {
    const { privateKey, deviceKey } = await newDeviceKey();
    expect(isDevicePublicKey(deviceKey)).toBe(true);
    expect(isDevicePublicKey(privateKey)).toBe(true);
    expect(devicePublicKeyFrom(privateKey)).toEqual(deviceKey);
    expect("d" in devicePublicKeyFrom(privateKey)).toBe(false);
    expect(() => devicePublicKeyFrom({ ...deviceKey, kty: "RSA" })).toThrow(Refusal);
    expect(() => devicePublicKeyFrom({ ...deviceKey, x: "short" })).toThrow(Refusal);
    expect(isE2eeSalt(salt)).toBe(true);
    expect(isE2eeSalt(salt.slice(0, 42))).toBe(false);
    expect(isE2eeSalt(`${salt}A`)).toBe(false);
    expect(decodeBase64Url(encodeBase64Url(new Uint8Array([1, 2, 3])))).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("sealing refuses a counter below one", async () => {
    const { sa } = await makePair();
    await expect(seal(sa, 0, "x")).rejects.toThrow("positive safe integer");
    await expect(seal(sa, 1.5, "x")).rejects.toThrow("positive safe integer");
  });
});
