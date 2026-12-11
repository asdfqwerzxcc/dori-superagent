import { randomBytes } from "node:crypto";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 12;
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 5 * 60_000;

export const mintCode = (): string => {
	const bytes = randomBytes(CODE_LENGTH);
	let code = "";
	for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
	return code;
};

export const randomHex = (byteLength = 16): string => randomBytes(byteLength).toString("hex");

export const sha256Hex = (value: string): string => new Bun.CryptoHasher("sha256").update(value).digest("hex");

export const timingSafeHexEqual = (a: string, b: string): boolean => {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
};

/** Log-safe rendering of a secret: length plus a hash prefix, never the value itself. */
export const redact = (secret: string): string => `len=${secret.length} sha256=${sha256Hex(secret).slice(0, 12)}`;

export type CodeState = {
	readonly plain: string;
	readonly hash: string;
	readonly expiresAt: number;
	consumed: boolean;
};

export const createCodeState = (now: number, ttlMs: number): CodeState => {
	const plain = mintCode();
	return { plain, hash: sha256Hex(plain), expiresAt: now + ttlMs, consumed: false };
};

export type CodeVerdict = "ok" | "bad_code" | "expired" | "used";

export const verifyCodeHash = (state: CodeState | null, hash: unknown, now: number): CodeVerdict => {
	if (state === null) return "bad_code";
	if (state.consumed) return "used";
	if (now > state.expiresAt) return "expired";
	if (typeof hash !== "string" || hash.length !== 64) return "bad_code";
	return timingSafeHexEqual(hash.toLowerCase(), state.hash) ? "ok" : "bad_code";
};

export class AttemptLimiter {
	readonly #max: number;
	readonly #windowMs: number;
	readonly #hits = new Map<string, number[]>();

	constructor(max = MAX_ATTEMPTS, windowMs = ATTEMPT_WINDOW_MS) {
		this.#max = max;
		this.#windowMs = windowMs;
	}

	allow(key: string, now: number): boolean {
		const recent = (this.#hits.get(key) ?? []).filter((at) => now - at < this.#windowMs);
		this.#hits.set(key, recent);
		return recent.length < this.#max;
	}

	record(key: string, now: number): void {
		const recent = this.#hits.get(key) ?? [];
		recent.push(now);
		this.#hits.set(key, recent);
	}

	reset(key: string): void {
		this.#hits.delete(key);
	}
}
