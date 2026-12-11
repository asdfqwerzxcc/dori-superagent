import { createKeyPair, deriveChannel, open as openSealed, seal, thumbprint } from "./channel.js";

/**
 * @param {{
 *   role: "host" | "peer",
 *   send: (frame: Record<string, unknown>) => void,
 *   onReady?: (fingerprint: string) => void,
 *   onStatus?: (text: string) => void,
 * }} options
 */
export const createSession = ({ role, send, onReady = () => { }, onStatus = () => { } }) => {
	let keyPair = null;
	let counterpartJwk = null;
	let sessionId = null;
	let key = null;
	let fingerprint = null;
	let sentConfirm = false;
	let peerConfirmed = false;
	let announced = false;

	const sealWith = async (payload) => {
		if (key === null) throw new Error("no session key");
		return seal(key, payload, sessionId);
	};

	const sendSealed = async (payload) => {
		const frame = await sealWith(payload);
		send({ t: "enc", ...frame });
	};

	const sendConfirm = async () => {
		await sendSealed({ kind: "confirm", from: role });
		sentConfirm = true;
	};

	const derive = async () => {
		const own = keyPair.publicJwk;
		const other = counterpartJwk;
		const hostJwk = role === "host" ? own : other;
		const peerJwk = role === "host" ? other : own;
		const channel = await deriveChannel({
			privateKey: keyPair.privateKey,
			peerJwk: other,
			hostThumbprint: await thumbprint(hostJwk),
			peerThumbprint: await thumbprint(peerJwk),
		});
		key = channel.key;
		fingerprint = channel.fingerprint;
		await sendConfirm();
		onStatus("키 확인 대기 — 상대 확인 프레임을 기다리는 중");
	};

	const start = async (id) => {
		sessionId = id;
		keyPair = await createKeyPair();
		if (role === "host") send({ t: "kx", pub: keyPair.publicJwk });
		onStatus("키 교환 중");
	};

	// One key exchange per session: a kx that arrives after the key exists is dropped, so a relay
	// cannot swap keys or the displayed fingerprint after the two sides compared them.
	const onKx = async (pub) => {
		if (key !== null || counterpartJwk !== null) return "ignored";
		if (keyPair === null) return "not_started";
		counterpartJwk = pub;
		if (role === "peer") send({ t: "kx", pub: keyPair.publicJwk });
		await derive();
		return "derived";
	};

	const onEncrypted = async (iv, ct) => {
		if (key === null) return "no_key";
		const payload = await openSealed(key, iv, ct, sessionId);
		if (payload.kind === "confirm") {
			if (payload.from === role) return "reflected_confirm";
			peerConfirmed = true;
			if (sentConfirm && !announced) {
				announced = true;
				onReady(fingerprint);
			}
			return "confirmed";
		}
		if (!peerConfirmed) return "not_confirmed";
		return { payload };
	};

	const sealPayload = async (payload) => {
		if (!sentConfirm || !peerConfirmed) throw new Error("session not confirmed");
		return sealWith(payload);
	};

	const state = () => ({ role, sessionId, key, fingerprint, ready: sentConfirm && peerConfirmed });

	return { start, onKx, onEncrypted, sealPayload, state };
};
