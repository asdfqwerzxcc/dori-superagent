import { askAgent } from "./link-client.ts";
import {
  type DevicePrivateJwk,
  type DevicePublicKey,
  type SealSession,
  type SealedMessage,
  deriveSealSession,
  encodeBase64Url,
  openMessage,
  parseSealedMessage,
  publicFromPrivate,
  sealMessage,
} from "./link-seal.ts";
import { type ExecAnswer, type ExecRequest, parseExecAnswer } from "./link-exec.ts";
import { type LinkDevice, findDevice, readDevices, withDevice, writeDevices } from "./link-store.ts";
import { Refusal } from "./refusal.ts";

const DEFAULT_TIMEOUT_MS = 120_000;

export type ExecSeal = { message: SealedMessage; session: SealSession; counter: number };

const sealFields = (
  device: LinkDevice,
): { deviceKey: DevicePublicKey; privateKey: DevicePrivateJwk; e2eeSalt: string } => {
  const { deviceKey, devicePrivateKey, e2eeSalt } = device;
  if (deviceKey === undefined || devicePrivateKey === undefined || e2eeSalt === undefined)
    throw new Refusal(`device ${device.name} has no seal key: pair it again`);
  return { deviceKey, privateKey: devicePrivateKey, e2eeSalt };
};

export const buildExecRequest = async (device: LinkDevice, request: ExecRequest): Promise<ExecSeal> => {
  const fields = sealFields(device);
  const session = await deriveSealSession(
    { deviceKey: publicFromPrivate(fields.privateKey), privateKey: fields.privateKey },
    { deviceKey: fields.deviceKey },
    fields.e2eeSalt,
  );
  const counter = (device.sendCounter ?? 0) + 1;
  const message = await sealMessage(session.sendKey, {
    sessionId: session.sessionId,
    senderId: session.localId,
    recipientId: session.peerId,
    counter,
    plaintext: JSON.stringify(request),
  });
  return { message, session, counter };
};

export const newRequestId = (): string => encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));

const saveCounter = (
  home: string,
  name: string,
  patch: Partial<Pick<LinkDevice, "sendCounter" | "replyCounter">>,
): void => {
  const config = readDevices(home);
  const device = findDevice(config, name);
  if (device === undefined) throw new Refusal(`no linked device ${name}`);
  writeDevices(home, withDevice(config, { ...device, ...patch }));
};

const errorOf = (body: string): string => {
  const parsed = ((): unknown => {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  })();
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const error = (parsed as Record<string, unknown>)["error"];
    if (typeof error === "string") return error;
  }
  return body.trim() === "" ? "(empty body)" : body.trim();
};

export const execOnDevice = async (
  home: string,
  name: string,
  request: ExecRequest,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ExecAnswer> => {
  const config = readDevices(home);
  const device = findDevice(config, name);
  if (device === undefined) throw new Refusal(`no linked device ${name}: run dori devices`);
  const sealed = await buildExecRequest(device, request);
  saveCounter(home, name, { sendCounter: sealed.counter });

  const answer = await askAgent(
    device.address,
    { cert: device.cert, fingerprint: device.fingerprint },
    {
      method: "POST",
      path: "/exec",
      body: sealed.message,
      headers: { authorization: `Bearer ${device.token}` },
    },
    timeoutMs,
  );
  if (answer.status !== 200) throw new Refusal(`${name} /exec answered ${answer.status}: ${errorOf(answer.body)}`);

  let reply: SealedMessage;
  try {
    reply = parseSealedMessage(JSON.parse(answer.body));
  } catch {
    throw new Refusal(`${name} answered /exec with something that is not a sealed message`);
  }
  let plaintext: string;
  try {
    plaintext = await openMessage(sealed.session.receiveKey, {
      sessionId: sealed.session.sessionId,
      senderId: sealed.session.peerId,
      recipientId: sealed.session.localId,
      lastCounter: device.replyCounter ?? 0,
      message: reply,
    });
  } catch (e) {
    throw e instanceof Refusal ? e : new Refusal(`cannot open ${name}'s sealed reply: ${String(e)}`);
  }
  let parsed: ExecAnswer;
  try {
    parsed = parseExecAnswer(JSON.parse(plaintext));
  } catch {
    throw new Refusal(`${name}'s sealed reply is not an exec answer`);
  }
  if (parsed.id !== request.id) throw new Refusal(`${name}'s sealed reply id does not match the request: refusing it`);
  saveCounter(home, name, { replyCounter: reply.counter });
  return parsed;
};
