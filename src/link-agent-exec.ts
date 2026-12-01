import { bearer, json } from "./link-http.ts";
import { type SealSession, deriveSealSession, openMessage, parseSealedMessage, sealMessage } from "./link-seal.ts";
import { readAgentSealKey } from "./link-seal-store.ts";
import { type ExecAnswer, allowMatch, parseExecRequest, readExecAllow, runAllowed } from "./link-exec.ts";
import { type AgentToken, findAgentToken, readAgentTokens, withTokenLock, writeAgentTokens } from "./link-tokens.ts";
import { Refusal } from "./refusal.ts";

export type ExecAgentContext = { home: string; log?: (line: string) => void };

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const updateToken = (
  home: string,
  name: string,
  hash: string,
  patch: Partial<Pick<AgentToken, "lastCounter" | "replyCounter">>,
): AgentToken => {
  const config = readAgentTokens(home);
  const found = config.tokens.find((token) => token.name === name && token.hash === hash);
  if (found === undefined) throw new Refusal(`device ${name} was re-paired during the request`);
  const updated = { ...found, ...patch };
  writeAgentTokens(home, {
    tokens: config.tokens.map((token) => (token.name === name && token.hash === hash ? updated : token)),
  });
  return updated;
};

const sealedReply = async (
  ctx: ExecAgentContext,
  session: SealSession,
  record: AgentToken,
  answer: ExecAnswer,
): Promise<Response> => {
  const fresh = readAgentTokens(ctx.home).tokens.find(
    (token) => token.name === record.name && token.hash === record.hash,
  );
  if (fresh === undefined) return json(403, { error: `device ${record.name} was re-paired during the request` });
  const counter = (fresh.replyCounter ?? 0) + 1;
  const message = await sealMessage(session.sendKey, {
    sessionId: session.sessionId,
    senderId: session.localId,
    recipientId: session.peerId,
    counter,
    plaintext: JSON.stringify(answer),
  });
  try {
    updateToken(ctx.home, record.name, record.hash, { replyCounter: counter });
  } catch (e) {
    return json(403, { error: messageOf(e) });
  }
  return json(200, message);
};

const handleLocked = async (ctx: ExecAgentContext, token: string, raw: unknown): Promise<Response> => {
  const record = findAgentToken(readAgentTokens(ctx.home), token);
  if (record === undefined) return json(401, { error: "unauthorized" });
  if (record.deviceKey === undefined || record.e2eeSalt === undefined)
    return json(403, { error: "device has no E2EE key: pair it again" });
  const agentKey = readAgentSealKey(ctx.home);
  if (agentKey === undefined) return json(403, { error: "agent has no E2EE key: pair a device first" });

  let message: ReturnType<typeof parseSealedMessage>;
  try {
    message = parseSealedMessage(raw);
  } catch (e) {
    return json(400, { error: messageOf(e) });
  }
  const lastCounter = record.lastCounter ?? 0;
  if (message.counter <= lastCounter)
    return json(409, {
      error: `replay: counter ${message.counter} is not greater than the last seen ${lastCounter}`,
    });

  let session: SealSession;
  try {
    session = await deriveSealSession(
      { deviceKey: agentKey.deviceKey, privateKey: agentKey.privateKey },
      { deviceKey: record.deviceKey },
      record.e2eeSalt,
    );
  } catch (e) {
    return json(403, { error: messageOf(e) });
  }

  let plaintext: string;
  try {
    plaintext = await openMessage(session.receiveKey, {
      sessionId: session.sessionId,
      senderId: session.peerId,
      recipientId: session.localId,
      lastCounter,
      message,
    });
  } catch (e) {
    return json(403, { error: messageOf(e) });
  }
  try {
    updateToken(ctx.home, record.name, record.hash, { lastCounter: message.counter });
  } catch (e) {
    return json(403, { error: messageOf(e) });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return json(400, { error: "the sealed request is not JSON" });
  }
  let request: ReturnType<typeof parseExecRequest>;
  try {
    request = parseExecRequest(parsed);
  } catch (e) {
    const id = isRecord(parsed) && typeof parsed["id"] === "string" ? parsed["id"] : undefined;
    if (id === undefined) return json(400, { error: messageOf(e) });
    return sealedReply(ctx, session, record, { id, error: messageOf(e) });
  }

  let answer: ExecAnswer;
  try {
    const entry = allowMatch(readExecAllow(ctx.home), request.command, request.argv);
    if (entry === undefined) {
      answer = { id: request.id, error: `command not allowed: ${request.command}` };
    } else {
      const result = await runAllowed(entry, request);
      answer = { id: request.id, ...result };
      ctx.log?.(`exec ${record.name} ${request.command} exit=${result.exitCode}`);
    }
  } catch (e) {
    answer = { id: request.id, error: messageOf(e) };
  }
  return sealedReply(ctx, session, record, answer);
};

export const handleExec = async (req: Request, ctx: ExecAgentContext): Promise<Response> => {
  const token = bearer(req);
  if (token === undefined) return json(401, { error: "unauthorized" });
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json(400, { error: "body must be JSON" });
  }
  return withTokenLock(ctx.home, () => handleLocked(ctx, token, raw));
};
