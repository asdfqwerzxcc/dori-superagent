const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const hex = (buffer) =>
	Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");

export const sha256Hex = async (text) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

export const b64 = (bytes) => {
	const view = new Uint8Array(bytes);
	let binary = "";
	for (let i = 0; i < view.length; i += 0x8000) {
		binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
	}
	return btoa(binary);
};

export const unb64 = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

export const randomId = () => hex(crypto.getRandomValues(new Uint8Array(12)));

export const createKeyPair = async () => {
	const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
	const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
	return { privateKey: pair.privateKey, publicJwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y } };
};

export const thumbprint = async (jwk) => sha256Hex(`${jwk.kty}|${jwk.crv}|${jwk.x}|${jwk.y}`);

export const deriveChannel = async ({ privateKey, peerJwk, hostThumbprint, peerThumbprint }) => {
	const peerKey = await crypto.subtle.importKey(
		"jwk",
		{ kty: "EC", crv: "P-256", x: peerJwk.x, y: peerJwk.y },
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[],
	);
	const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peerKey }, privateKey, 256);
	const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: encoder.encode("pair-socket/v1"),
			info: encoder.encode(`pair-socket/v1|${hostThumbprint}|${peerThumbprint}`),
		},
		ikm,
		256,
	);
	const key = await crypto.subtle.importKey("raw", bits, "AES-GCM", false, ["encrypt", "decrypt"]);
	return { key, fingerprint: (await sha256Hex(`fp|${hex(bits)}`)).slice(0, 16) };
};

export const seal = async (key, value, aad) => {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
		key,
		encoder.encode(JSON.stringify(value)),
	);
	return { iv: b64(iv), ct: b64(ct) };
};

export const open = async (key, iv, ct, aad) => {
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: unb64(iv), additionalData: encoder.encode(aad) },
		key,
		unb64(ct),
	);
	return JSON.parse(decoder.decode(plain));
};
