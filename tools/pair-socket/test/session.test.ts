import { describe, expect, test } from "bun:test";
import { createKeyPair, seal } from "../public/channel.js";
import { createSession } from "../public/session.js";

type Frame = Record<string, unknown>;
type Side = "host" | "peer";
type Handler = (frame: Frame) => Promise<unknown>;

const other = (side: Side): Side => (side === "host" ? "peer" : "host");

const makeWire = (drop: (frame: Frame) => boolean = () => false) => {
	const queue: { to: Side; frame: Frame }[] = [];
	const handlers: { host?: Handler; peer?: Handler } = {};
	const errors: { side: Side; message: string }[] = [];

	const enqueue = (to: Side, frame: Frame): void => {
		if (drop(frame)) return;
		queue.push({ to, frame });
	};

	return {
		send:
			(from: Side) =>
				async (frame: Frame): Promise<void> =>
					enqueue(other(from), frame),
		attack: (to: Side, frame: Frame): void => enqueue(to, frame),
		attach: (side: Side, handler: Handler): void => {
			handlers[side] = handler;
		},
		settle: async (): Promise<void> => {
			for (let guard = 0; guard < 1000; guard += 1) {
				const next = queue.shift();
				if (next === undefined) return;
				const handler = handlers[next.to];
				if (handler === undefined) continue;
				try {
					await handler(next.frame);
				} catch (error) {
					errors.push({ side: next.to, message: error instanceof Error ? error.message : String(error) });
				}
			}
			throw new Error("wire did not settle");
		},
		errors,
	};
};

const isConfirm = (frame: Frame): boolean => frame["t"] === "enc";

const setup = async (options: { dropConfirms?: boolean } = {}) => {
	const wire = makeWire(options.dropConfirms ? isConfirm : () => false);
	let hostReady: string | null = null;
	let peerReady: string | null = null;
	const received: { host: Frame[]; peer: Frame[] } = { host: [], peer: [] };
	const hostSession = createSession({
		role: "host",
		send: wire.send("host"),
		onReady: (fingerprint: string) => {
			hostReady = fingerprint;
		},
	});
	const peerSession = createSession({
		role: "peer",
		send: wire.send("peer"),
		onReady: (fingerprint: string) => {
			peerReady = fingerprint;
		},
	});
	wire.attach("host", async (frame) => {
		if (frame["t"] === "kx") {
			await hostSession.onKx(frame["pub"] as Record<string, string>);
			return;
		}
		if (frame["t"] !== "enc") return;
		const result = await hostSession.onEncrypted(String(frame["iv"]), String(frame["ct"]));
		if (typeof result === "object" && "payload" in result) received.host.push(result.payload as Frame);
	});
	wire.attach("peer", async (frame) => {
		if (frame["t"] === "kx") {
			await peerSession.onKx(frame["pub"] as Record<string, string>);
			return;
		}
		if (frame["t"] !== "enc") return;
		const result = await peerSession.onEncrypted(String(frame["iv"]), String(frame["ct"]));
		if (typeof result === "object" && "payload" in result) received.peer.push(result.payload as Frame);
	});
	const start = async (id: string): Promise<void> => {
		await hostSession.start(id);
		await peerSession.start(id);
	};
	return { wire, hostSession, peerSession, received, start, ready: () => ({ hostReady, peerReady }) };
};

describe("session handshake", () => {
	test("both sides derive the same key and confirm it per direction", async () => {
		const net = await setup();
		await net.start("session-a");
		await net.wire.settle();

		const hostState = net.hostSession.state();
		const peerState = net.peerSession.state();
		expect(hostState.ready).toBe(true);
		expect(peerState.ready).toBe(true);
		expect(hostState.fingerprint).toBe(peerState.fingerprint);
		expect(net.ready().hostReady).toBe(hostState.fingerprint);
		expect(net.ready().peerReady).toBe(hostState.fingerprint);
	});

	test("a forged kx after the key exists is ignored and cannot replace the fingerprint", async () => {
		const net = await setup();
		await net.start("session-b");
		await net.wire.settle();
		const before = net.hostSession.state().fingerprint;

		const attacker = await createKeyPair();
		const attackerKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
		net.wire.attack("host", { t: "kx", pub: attacker.publicJwk });
		net.wire.attack("peer", { t: "kx", pub: attacker.publicJwk });
		await net.wire.settle();

		expect(net.hostSession.state().fingerprint).toBe(before);
		expect(net.peerSession.state().fingerprint).toBe(before);

		const realKey = net.peerSession.state().key as CryptoKey;
		const genuine = await seal(realKey, { kind: "content", id: "x", text: "real" }, "session-b");
		net.wire.attack("host", { t: "enc", ...genuine });
		await net.wire.settle();
		expect(net.received.host.at(-1)?.["text"]).toBe("real");

		const forged = await seal(attackerKey, { kind: "content", id: "x", text: "forged" }, "session-b");
		net.wire.attack("host", { t: "enc", ...forged });
		await net.wire.settle();
		expect(net.received.host.some((frame) => frame["text"] === "forged")).toBe(false);
		expect(net.wire.errors.some((error) => error.side === "host")).toBe(true);
	});

	test("payloads are refused until the peer confirmation arrives", async () => {
		const net = await setup({ dropConfirms: true });
		await net.start("session-c");
		await net.wire.settle();

		const state = net.hostSession.state();
		expect(state.key).not.toBeNull();
		expect(state.ready).toBe(false);
		expect(net.ready().hostReady).toBeNull();
		await expect(net.hostSession.sealPayload({ kind: "content", id: "y", text: "early" })).rejects.toThrow(
			/session not confirmed/,
		);

		const early = await seal(state.key as CryptoKey, { kind: "content", id: "y", text: "early" }, "session-c");
		expect(await net.hostSession.onEncrypted(String(early.iv), String(early.ct))).toBe("not_confirmed");
	});

	test("a reflected confirmation is not counted as the peer's", async () => {
		const net = await setup({ dropConfirms: true });
		await net.start("session-d");
		await net.wire.settle();
		const hostKey = net.hostSession.state().key as CryptoKey;

		const reflected = await seal(hostKey, { kind: "confirm", from: "host" }, "session-d");
		expect(await net.hostSession.onEncrypted(String(reflected.iv), String(reflected.ct))).toBe("reflected_confirm");
		expect(net.hostSession.state().ready).toBe(false);
		expect(net.ready().hostReady).toBeNull();
	});
});
