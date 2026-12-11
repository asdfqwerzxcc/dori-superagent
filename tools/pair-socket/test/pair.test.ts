import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { b64, createKeyPair } from "../public/channel.js";
import {
	closeAll,
	exchangeKeys,
	pairPeers,
	receiveSealed,
	sendSealed,
	startApp,
	waitUntil,
	type WsClient,
} from "./helpers.ts";
import type { PairSocketApp } from "../src/app.ts";

const live: PairSocketApp[] = [];
const sockets: WsClient[] = [];

afterEach(() => {
	closeAll(sockets.splice(0));
	for (const app of live.splice(0)) app.stop();
});

const boot = async (): Promise<PairSocketApp> => {
	const app = await startApp();
	live.push(app);
	return app;
};

describe("encrypted pairing", () => {
	test("text sent by the peer reaches the host only after approval and never as plaintext", async () => {
		const app = await boot();
		const { host, peer, sessionId } = await pairPeers(app);
		sockets.push(host, peer);

		const secret = "sk-live-Qm9ubmllLVRva2VuLVNlY3JldC0xMjM0NTY3ODkw";
		const keys = await exchangeKeys(host, peer);
		expect(keys.fingerprint).toMatch(/^[0-9a-f]{16}$/);

		await sendSealed(peer, keys.peerKey, sessionId, {
			kind: "offer",
			id: "t1",
			contentType: "text",
			size: secret.length,
		});
		const offer = await receiveSealed(host, keys.hostKey, sessionId);
		expect(offer["kind"]).toBe("offer");
		expect(offer["contentType"]).toBe("text");

		await sendSealed(host, keys.hostKey, sessionId, { kind: "decision", id: "t1", accept: true });
		expect(await receiveSealed(peer, keys.peerKey, sessionId)).toMatchObject({ kind: "decision", accept: true });

		await sendSealed(peer, keys.peerKey, sessionId, { kind: "content", id: "t1", text: secret });
		const content = await receiveSealed(host, keys.hostKey, sessionId);
		expect(content["text"]).toBe(secret);

		for (const raw of [...host.frames, ...peer.frames]) {
			expect(raw).not.toContain(secret);
			expect(raw).not.toContain("sk-live");
			expect(raw).toContain('"t":"');
		}
		expect(host.frames.some((raw) => raw.includes('"t":"enc"'))).toBe(true);
		expect(peer.frames.some((raw) => raw.includes('"t":"enc"'))).toBe(true);
	});

	test("file sent by the host reaches the peer intact after the peer accepts", async () => {
		const app = await boot();
		const { host, peer, sessionId } = await pairPeers(app);
		sockets.push(host, peer);
		const keys = await exchangeKeys(host, peer);

		const bytes = randomBytes(64 * 1024);
		const dataB64 = b64(bytes);
		await sendSealed(host, keys.hostKey, sessionId, {
			kind: "offer",
			id: "f1",
			contentType: "file",
			name: "token.txt",
			size: bytes.length,
			mime: "text/plain",
		});
		expect(await receiveSealed(peer, keys.peerKey, sessionId)).toMatchObject({ kind: "offer", name: "token.txt" });

		await sendSealed(peer, keys.peerKey, sessionId, { kind: "decision", id: "f1", accept: true });
		await receiveSealed(host, keys.hostKey, sessionId);
		await sendSealed(host, keys.hostKey, sessionId, { kind: "content", id: "f1", dataB64, name: "token.txt" });

		const content = await receiveSealed(peer, keys.peerKey, sessionId);
		expect(content["name"]).toBe("token.txt");
		expect(Buffer.from(String(content["dataB64"]), "base64").equals(bytes)).toBe(true);
	});

	test("a second kx from either side is refused and never relayed", async () => {
		const app = await boot();
		const { host, peer } = await pairPeers(app);
		sockets.push(host, peer);

		const hostPair = await createKeyPair();
		const peerPair = await createKeyPair();
		host.send({ t: "kx", pub: hostPair.publicJwk });
		await peer.expectType("kx");
		host.send({ t: "kx", pub: hostPair.publicJwk });
		expect(await host.expectType("error")).toMatchObject({ code: "kx_already_sent" });

		peer.send({ t: "kx", pub: peerPair.publicJwk });
		await host.expectType("kx");
		peer.send({ t: "kx", pub: peerPair.publicJwk });
		expect(await peer.expectType("error")).toMatchObject({ code: "kx_already_sent" });

		await waitUntil(() => host.frames.length > 0 && peer.frames.length > 0, 500);
		expect(peer.frames.filter((raw) => raw.includes('"t":"kx"'))).toHaveLength(1);
		expect(host.frames.filter((raw) => raw.includes('"t":"kx"'))).toHaveLength(1);
	});

	test("a declined offer never gets its content delivered", async () => {
		const app = await boot();
		const { host, peer, sessionId } = await pairPeers(app);
		sockets.push(host, peer);
		const keys = await exchangeKeys(host, peer);

		await sendSealed(peer, keys.peerKey, sessionId, { kind: "offer", id: "d1", contentType: "text", size: 6 });
		await receiveSealed(host, keys.hostKey, sessionId);
		await sendSealed(host, keys.hostKey, sessionId, { kind: "decision", id: "d1", accept: false });
		expect(await receiveSealed(peer, keys.peerKey, sessionId)).toMatchObject({ kind: "decision", accept: false });

		const inbox = host.frames.filter((raw) => raw.includes('"t":"enc"'));
		expect(inbox).toHaveLength(1);
	});
});
