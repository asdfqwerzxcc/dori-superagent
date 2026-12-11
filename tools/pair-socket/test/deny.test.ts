import { afterEach, describe, expect, test } from "bun:test";
import { sha256Hex } from "../public/channel.js";
import { validateBindHost, pickLanAddress } from "../src/lan-ip.ts";
import type { PairSocketApp } from "../src/app.ts";
import { closeAll, openHost, pairPeers, startApp, waitUntil, WsClient } from "./helpers.ts";

const live: PairSocketApp[] = [];
const sockets: WsClient[] = [];

afterEach(() => {
	closeAll(sockets.splice(0));
	for (const app of live.splice(0)) app.stop();
});

const boot = async (overrides: { codeTtlMs?: number; maxAttempts?: number } = {}): Promise<PairSocketApp> => {
	const app = await startApp(overrides);
	live.push(app);
	return app;
};

const connectPeer = async (app: PairSocketApp, codeHash: string): Promise<WsClient> => {
	const peer = await WsClient.connect(`ws://127.0.0.1:${app.port}/ws`);
	sockets.push(peer);
	peer.send({ t: "pair", codeHash });
	return peer;
};

describe("pairing refusals", () => {
	test("a wrong code is denied and the socket stays unpaired", async () => {
		const app = await boot();
		const host = await openHost(app);
		sockets.push(host);
		const peer = await connectPeer(app, await sha256Hex("ZZZZZZZZZZZZ"));

		expect(await peer.expectType("pair_denied")).toMatchObject({ reason: "bad_code" });
		peer.send({ t: "enc", iv: "AAAA", ct: "AAAA" });
		expect(await peer.expectType("error")).toMatchObject({ code: "not_paired" });

		await waitUntil(() => !host.frames.some((raw) => raw.includes('"t":"pending"')), 300);
		expect(host.frames.some((raw) => raw.includes('"t":"pending"'))).toBe(false);
	});

	test("an expired code is denied even when everything else matches", async () => {
		const app = await boot({ codeTtlMs: 50 });
		const code = app.codeInfo()?.code ?? "";
		expect(code).toHaveLength(12);
		await waitUntil(() => Date.now() > (app.codeInfo()?.expiresAt ?? 0), 3000);
		const peer = await connectPeer(app, await sha256Hex(code));
		expect(await peer.expectType("pair_denied")).toMatchObject({ reason: "expired" });
	});

	test("a code works once, the second attempt with the same code is denied", async () => {
		const app = await boot();
		const code = app.codeInfo()?.code ?? "";
		const paired = await pairPeers(app);
		sockets.push(paired.host, paired.peer);

		const late = await connectPeer(app, await sha256Hex(code));
		expect(await late.expectType("pair_denied")).toMatchObject({ reason: "used" });
	});

	test("a pending peer cannot send before the host approves, and a denial ends the request", async () => {
		const app = await boot();
		const code = app.codeInfo()?.code ?? "";
		const host = await openHost(app);
		const peer = await connectPeer(app, await sha256Hex(code));
		sockets.push(host, peer);

		await peer.expectType("pair_pending");
		const request = await host.expectType("pending");
		peer.send({ t: "enc", iv: "AAAA", ct: "AAAA" });
		expect(await peer.expectType("error")).toMatchObject({ code: "not_paired" });
		expect(host.frames.some((raw) => raw.includes('"t":"enc"'))).toBe(false);

		host.send({ t: "deny", sessionId: String(request["sessionId"]) });
		expect(await peer.expectType("pair_denied")).toMatchObject({ reason: "denied" });
		peer.send({ t: "enc", iv: "AAAA", ct: "AAAA" });
		expect(await peer.expectType("error")).toMatchObject({ code: "not_paired" });
	});

	test("repeated wrong codes from one address hit the attempt limit", async () => {
		const app = await boot({ maxAttempts: 3 });
		for (let i = 0; i < 3; i += 1) {
			const peer = await connectPeer(app, await sha256Hex(`WRONGCODE${i}XX`));
			expect(await peer.expectType("pair_denied")).toMatchObject({ reason: "bad_code" });
			peer.close();
		}
		const blocked = await connectPeer(app, await sha256Hex(app.codeInfo()?.code ?? ""));
		expect(await blocked.expectType("pair_denied")).toMatchObject({ reason: "rate_limited" });
	});

	test("logs carry only length and hash, never the code or host token", async () => {
		const app = await boot();
		const code = app.codeInfo()?.code ?? "";
		const paired = await pairPeers(app);
		sockets.push(paired.host, paired.peer);
		await waitUntil(() => app.logs.some((line) => line.includes("paired")), 2000);

		const joined = app.logs.join("\n");
		expect(joined).not.toContain(code);
		expect(joined).not.toContain(app.hostToken);
		expect(joined).toContain(
			`code minted len=12 sha256=${new Bun.CryptoHasher("sha256").update(code).digest("hex").slice(0, 12)}`,
		);
	});

	test("wildcard and foreign binds are refused", () => {
		expect(() => validateBindHost("0.0.0.0")).toThrow(/never all interfaces/);
		expect(() => validateBindHost("::")).toThrow(/never all interfaces/);
		expect(() => validateBindHost("203.0.113.9")).toThrow(/not an address of this machine/);
		expect(validateBindHost("127.0.0.1")).toBe("127.0.0.1");
		expect(pickLanAddress()).not.toBe("0.0.0.0");
	});
});
