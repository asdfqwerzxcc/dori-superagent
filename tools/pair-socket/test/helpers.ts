import { createPairServer, type PairSocketApp } from "../src/app.ts";
import { createKeyPair, deriveChannel, open as openSealed, seal, sha256Hex, thumbprint } from "../public/channel.js";

export type Msg = Record<string, unknown>;

export class WsClient {
	readonly socket: WebSocket;
	readonly frames: string[] = [];
	readonly #inbox: Msg[] = [];
	readonly #waiters: { match: (msg: Msg) => boolean; resolve: (msg: Msg) => void }[] = [];

	private constructor(url: string) {
		this.socket = new WebSocket(url);
		this.socket.addEventListener("message", (event) => {
			const raw = String(event.data);
			this.frames.push(raw);
			const msg = JSON.parse(raw) as Msg;
			const index = this.#waiters.findIndex((waiter) => waiter.match(msg));
			if (index >= 0) {
				const [waiter] = this.#waiters.splice(index, 1);
				waiter?.resolve(msg);
				return;
			}
			this.#inbox.push(msg);
		});
	}

	static async connect(url: string): Promise<WsClient> {
		const client = new WsClient(url);
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`connect timeout: ${url}`)), 4000);
			client.socket.addEventListener(
				"open",
				() => {
					clearTimeout(timer);
					resolve();
				},
				{ once: true },
			);
			client.socket.addEventListener(
				"error",
				() => {
					clearTimeout(timer);
					reject(new Error(`connect error: ${url}`));
				},
				{ once: true },
			);
		});
		return client;
	}

	send(value: Msg): void {
		this.socket.send(JSON.stringify(value));
	}

	expect(match: (msg: Msg) => boolean, timeoutMs = 4000): Promise<Msg> {
		const index = this.#inbox.findIndex(match);
		if (index >= 0) {
			const [msg] = this.#inbox.splice(index, 1);
			return Promise.resolve(msg ?? {});
		}
		return new Promise<Msg>((resolve, reject) => {
			const waiter = { match, resolve };
			this.#waiters.push(waiter);
			setTimeout(() => {
				const at = this.#waiters.indexOf(waiter);
				if (at < 0) return;
				this.#waiters.splice(at, 1);
				const seen = this.#inbox.map((msg) => String(msg["t"])).join(", ");
				reject(new Error(`timed out waiting for message; inbox=[${seen}]`));
			}, timeoutMs);
		});
	}

	expectType(type: string, timeoutMs = 4000): Promise<Msg> {
		return this.expect((msg) => msg["t"] === type, timeoutMs);
	}

	close(): void {
		this.socket.close();
	}
}

export const startApp = async (
	overrides: { codeTtlMs?: number; maxAttempts?: number } = {},
): Promise<PairSocketApp> => {
	const app = createPairServer({ hostname: "127.0.0.1", port: 0, ...overrides });
	await waitUntil(() => app.port > 0, 4000);
	return app;
};

export const waitUntil = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitUntil timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};

export type PairedHost = {
	readonly host: WsClient;
	readonly peer: WsClient;
	readonly sessionId: string;
};

export const openHost = async (app: PairSocketApp): Promise<WsClient> => {
	const host = await WsClient.connect(`ws://127.0.0.1:${app.port}/ws`);
	host.send({ t: "host", token: app.hostToken });
	await host.expectType("host_ok");
	return host;
};

export const pairPeers = async (app: PairSocketApp): Promise<PairedHost> => {
	const code = app.codeInfo()?.code ?? "";
	const host = await openHost(app);
	const peer = await WsClient.connect(`ws://127.0.0.1:${app.port}/ws`);
	peer.send({ t: "pair", codeHash: await sha256Hex(code) });
	await peer.expectType("pair_pending");
	const request = await host.expectType("pending");
	const sessionId = String(request["sessionId"]);
	host.send({ t: "approve", sessionId });
	await host.expectType("paired");
	await peer.expectType("paired");
	return { host, peer, sessionId };
};

export type SessionKeys = { readonly hostKey: CryptoKey; readonly peerKey: CryptoKey; readonly fingerprint: string };

export const exchangeKeys = async (host: WsClient, peer: WsClient): Promise<SessionKeys> => {
	const hostPair = await createKeyPair();
	const peerPair = await createKeyPair();
	host.send({ t: "kx", pub: hostPair.publicJwk });
	const peerGotHost = await peer.expectType("kx");
	peer.send({ t: "kx", pub: peerPair.publicJwk });
	const hostGotPeer = await host.expectType("kx");
	const hostThumbprint = await thumbprint(hostPair.publicJwk);
	const peerThumbprint = await thumbprint(peerPair.publicJwk);
	const hostChannel = await deriveChannel({
		privateKey: hostPair.privateKey,
		peerJwk: hostGotPeer["pub"] as Record<string, string>,
		hostThumbprint,
		peerThumbprint,
	});
	const peerChannel = await deriveChannel({
		privateKey: peerPair.privateKey,
		peerJwk: peerGotHost["pub"] as Record<string, string>,
		hostThumbprint,
		peerThumbprint,
	});
	if (hostChannel.fingerprint !== peerChannel.fingerprint) throw new Error("fingerprints diverged");
	return { hostKey: hostChannel.key, peerKey: peerChannel.key, fingerprint: hostChannel.fingerprint };
};

export const sendSealed = async (client: WsClient, key: CryptoKey, sessionId: string, payload: Msg): Promise<void> => {
	const frame = await seal(key, payload, sessionId);
	client.send({ t: "enc", ...frame });
};

export const receiveSealed = async (client: WsClient, key: CryptoKey, sessionId: string): Promise<Msg> => {
	const frame = await client.expectType("enc");
	const payload = (await openSealed(key, String(frame["iv"]), String(frame["ct"]), sessionId)) as Msg;
	return payload;
};

export const closeAll = (clients: readonly WsClient[]): void => {
	for (const client of clients) client.close();
};
