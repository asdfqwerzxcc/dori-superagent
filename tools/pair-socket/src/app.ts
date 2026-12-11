import { join } from "node:path";
import { type Server, type ServerWebSocket, serve } from "bun";
import { hostForUrl } from "./lan-ip.ts";
import {
	AttemptLimiter,
	type CodeState,
	createCodeState,
	randomHex,
	redact,
	sha256Hex,
	timingSafeHexEqual,
	verifyCodeHash,
} from "./pairing.ts";

export type SocketData = { readonly ip: string };
type Socket = ServerWebSocket<SocketData>;
type Role = "anon" | "host" | "peer";
type Client = { readonly ip: string; role: Role; sessionId?: string | undefined };

type Pending = { readonly peer: Socket; readonly ip: string; readonly createdAt: number };
type Session = {
	readonly host: Socket;
	readonly peer: Socket;
	readonly createdAt: number;
	readonly kx: { host: boolean; peer: boolean };
};

export type AppOptions = {
	readonly hostname: string;
	readonly port: number;
	readonly tls?: { readonly cert: string; readonly key: string } | undefined;
	readonly codeTtlMs?: number;
	readonly attemptWindowMs?: number;
	readonly maxAttempts?: number;
	readonly pendingTtlMs?: number;
	readonly log?: (line: string) => void;
};

export type CodeInfo = { readonly code: string; readonly url: string; readonly expiresAt: number };

export type PairSocketApp = {
	readonly server: Server<SocketData>;
	readonly hostname: string;
	readonly port: number;
	readonly baseUrl: string;
	readonly hostToken: string;
	readonly logs: readonly string[];
	codeInfo: () => CodeInfo | null;
	hostConsoleUrl: () => string;
	stop: () => void;
};

const MAX_PENDING = 5;
const MAX_ENC_CHARS = 3_200_000;
const MAX_PUB_JWK_CHARS = 200;
const PUBLIC_DIR = join(import.meta.dir, "..", "public");

const pages = new Map<string, string>([
	["/", "index.html"],
	["/pair", "pair.html"],
	["/app.js", "app.js"],
	["/session.js", "session.js"],
	["/channel.js", "channel.js"],
	["/app.css", "app.css"],
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const createPairServer = (opts: AppOptions): PairSocketApp => {
	const now = (): number => Date.now();
	const ttlMs = opts.codeTtlMs ?? 5 * 60_000;
	const pendingTtlMs = opts.pendingTtlMs ?? 2 * 60_000;
	const logs: string[] = [];
	const log = (line: string): void => {
		const stamped = `${new Date().toISOString()} ${line}`;
		logs.push(stamped);
		opts.log?.(stamped);
	};
	const limiter = new AttemptLimiter(opts.maxAttempts ?? 5, opts.attemptWindowMs ?? 5 * 60_000);
	const hostToken = randomHex(24);
	let code: CodeState | null = null;
	let port = opts.port;

	const clients = new Map<Socket, Client>();
	const hosts = new Set<Socket>();
	const pending = new Map<string, Pending>();
	const sessions = new Map<string, Session>();

	const scheme = opts.tls === undefined ? "http" : "https";
	const pairUrlFor = (plain: string): string => `${scheme}://${hostForUrl(opts.hostname)}:${port}/pair#${plain}`;
	const codeInfo = (): CodeInfo | null =>
		code === null ? null : { code: code.plain, url: pairUrlFor(code.plain), expiresAt: code.expiresAt };

	const send = (ws: Socket, value: unknown): void => {
		if (ws.readyState === 1) ws.send(JSON.stringify(value));
	};
	const sendHosts = (value: unknown): void => {
		for (const ws of hosts) send(ws, value);
	};
	const mint = (reason: string): void => {
		code = createCodeState(now(), ttlMs);
		log(`code ${reason} ${redact(code.plain)} expiresAt=${new Date(code.expiresAt).toISOString()}`);
		sendHosts({ t: "code", ...codeInfo() });
	};

	const counterpartOf = (ws: Socket): Socket | null => {
		const client = clients.get(ws);
		if (client?.sessionId === undefined) return null;
		const session = sessions.get(client.sessionId);
		if (session === undefined) return null;
		return session.host === ws ? session.peer : session.host;
	};

	const dropSession = (ws: Socket): void => {
		const client = clients.get(ws);
		const sessionId = client?.sessionId;
		if (sessionId === undefined) return;
		const session = sessions.get(sessionId);
		sessions.delete(sessionId);
		const other = session === undefined ? null : session.host === ws ? session.peer : session.host;
		if (client !== undefined) client.sessionId = undefined;
		if (other !== null) {
			const otherClient = clients.get(other);
			if (otherClient !== undefined) otherClient.sessionId = undefined;
			send(other, { t: "peer_gone" });
		}
		log(`session closed id=${sessionId.slice(0, 6)}… reason=socket_closed`);
	};

	const startSession = (sessionId: string, hostWs: Socket, peerWs: Socket): void => {
		sessions.set(sessionId, { host: hostWs, peer: peerWs, createdAt: now(), kx: { host: false, peer: false } });
		const hostClient = clients.get(hostWs);
		const peerClient = clients.get(peerWs);
		if (hostClient !== undefined) hostClient.sessionId = sessionId;
		if (peerClient !== undefined) peerClient.sessionId = sessionId;
		send(hostWs, { t: "paired", sessionId, role: "host" });
		send(peerWs, { t: "paired", sessionId, role: "peer" });
		if (code !== null) code.consumed = true;
		log(`paired id=${sessionId.slice(0, 6)}… peers=2`);
	};

	const relay = (ws: Socket, payload: Record<string, unknown>): void => {
		const other = counterpartOf(ws);
		if (other === null) {
			send(ws, { t: "error", code: "not_paired" });
			return;
		}
		send(other, { t: "enc", ...payload });
	};

	// One key exchange per party: a second kx would silently replace a key both sides already compared.
	const relayKeyExchange = (ws: Socket, pub: Record<string, unknown>): void => {
		const sessionId = clients.get(ws)?.sessionId;
		const session = sessionId === undefined ? undefined : sessions.get(sessionId);
		if (session === undefined) {
			send(ws, { t: "error", code: "not_paired" });
			return;
		}
		const side = session.host === ws ? "host" : "peer";
		if (session.kx[side]) {
			log(`kx refused reason=second_key side=${side}`);
			send(ws, { t: "error", code: "kx_already_sent" });
			return;
		}
		session.kx[side] = true;
		send(side === "host" ? session.peer : session.host, { t: "kx", pub });
	};

	const handleHostAuth = (ws: Socket, msg: Record<string, unknown>): void => {
		const client = clients.get(ws);
		if (client === undefined) return;
		if (client.role !== "anon") {
			send(ws, { t: "error", code: "already_joined" });
			return;
		}
		const token = typeof msg["token"] === "string" ? msg["token"] : "";
		if (!limiter.allow(client.ip, now())) {
			log(`host auth rate_limited ip_len=${client.ip.length}`);
			send(ws, { t: "error", code: "rate_limited" });
			return;
		}
		if (token.length === 0 || !timingSafeHexEqual(sha256Hex(token), sha256Hex(hostToken))) {
			limiter.record(client.ip, now());
			log(`host auth rejected ip_len=${client.ip.length}`);
			send(ws, { t: "error", code: "bad_host_token" });
			return;
		}
		limiter.reset(client.ip);
		client.role = "host";
		hosts.add(ws);
		if (code === null || now() > code.expiresAt) mint("minted");
		send(ws, { t: "host_ok", code: codeInfo(), hostTokenLen: hostToken.length });
		for (const [sessionId, request] of pending) send(ws, { t: "pending", sessionId, createdAt: request.createdAt });
		log(`host joined clients=${hosts.size}`);
	};

	const handlePairRequest = (ws: Socket, msg: Record<string, unknown>): void => {
		const client = clients.get(ws);
		if (client === undefined) return;
		if (client.role !== "anon") {
			send(ws, { t: "error", code: "already_joined" });
			return;
		}
		const at = now();
		if (!limiter.allow(client.ip, at)) {
			log(`pair rate_limited ip_len=${client.ip.length}`);
			send(ws, { t: "pair_denied", reason: "rate_limited" });
			return;
		}
		const hash = typeof msg["codeHash"] === "string" ? msg["codeHash"] : "";
		const verdict = verifyCodeHash(code, hash, at);
		if (verdict !== "ok") {
			limiter.record(client.ip, at);
			log(`pair rejected reason=${verdict} ip_len=${client.ip.length}`);
			send(ws, { t: "pair_denied", reason: verdict });
			return;
		}
		if (pending.size >= MAX_PENDING) {
			send(ws, { t: "pair_denied", reason: "rate_limited" });
			return;
		}
		client.role = "peer";
		const sessionId = randomHex(12);
		pending.set(sessionId, { peer: ws, ip: client.ip, createdAt: at });
		send(ws, { t: "pair_pending", sessionId });
		sendHosts({ t: "pending", sessionId, createdAt: at });
		log(`pair pending id=${sessionId.slice(0, 6)}… clients=${pending.size}`);
	};

	const handleHostDecision = (ws: Socket, msg: Record<string, unknown>, approve: boolean): void => {
		const client = clients.get(ws);
		if (client?.role !== "host") {
			send(ws, { t: "error", code: "host_only" });
			return;
		}
		const sessionId = typeof msg["sessionId"] === "string" ? msg["sessionId"] : "";
		const request = pending.get(sessionId);
		if (request === undefined) {
			send(ws, { t: "error", code: "unknown_pending" });
			return;
		}
		if (now() - request.createdAt > pendingTtlMs) {
			pending.delete(sessionId);
			send(request.peer, { t: "pair_denied", reason: "timeout" });
			sendHosts({ t: "pending_gone", sessionId });
			return;
		}
		if (!approve) {
			pending.delete(sessionId);
			send(request.peer, { t: "pair_denied", reason: "denied" });
			sendHosts({ t: "pending_gone", sessionId });
			log(`pair denied id=${sessionId.slice(0, 6)}…`);
			return;
		}
		pending.delete(sessionId);
		if (code === null || now() > code.expiresAt || code.consumed) {
			send(request.peer, { t: "pair_denied", reason: "expired" });
			sendHosts({ t: "pending_gone", sessionId });
			return;
		}
		startSession(sessionId, ws, request.peer);
		sendHosts({ t: "pending_gone", sessionId });
	};

	const handleMessage = (ws: Socket, msg: Record<string, unknown>): void => {
		switch (msg["t"]) {
			case "host":
				handleHostAuth(ws, msg);
				return;
			case "pair":
				handlePairRequest(ws, msg);
				return;
			case "approve":
				handleHostDecision(ws, msg, true);
				return;
			case "deny":
				handleHostDecision(ws, msg, false);
				return;
			case "newcode":
				if (clients.get(ws)?.role !== "host") {
					send(ws, { t: "error", code: "host_only" });
					return;
				}
				mint("regenerated");
				return;
			case "kx": {
				const pub = isObject(msg["pub"]) ? msg["pub"] : null;
				if (pub === null || pub["kty"] !== "EC" || pub["crv"] !== "P-256") {
					send(ws, { t: "error", code: "bad_key" });
					return;
				}
				if (JSON.stringify(pub).length > MAX_PUB_JWK_CHARS) {
					send(ws, { t: "error", code: "bad_key" });
					return;
				}
				relayKeyExchange(ws, pub);
				return;
			}
			case "enc": {
				const iv = typeof msg["iv"] === "string" ? msg["iv"] : null;
				const ct = typeof msg["ct"] === "string" ? msg["ct"] : null;
				if (iv === null || ct === null || iv.length > 64 || ct.length > MAX_ENC_CHARS) {
					send(ws, { t: "error", code: "bad_frame" });
					return;
				}
				relay(ws, { iv, ct });
				return;
			}
			default:
				send(ws, { t: "error", code: "unknown_type" });
		}
	};

	const server = serve<SocketData>({
		hostname: opts.hostname,
		port: opts.port,
		development: false,
		...(opts.tls === undefined ? {} : { tls: opts.tls }),
		fetch: async (req, bunServer) => {
			const url = new URL(req.url);
			if (url.pathname === "/ws") {
				const ip = bunServer.requestIP(req)?.address ?? "unknown";
				if (bunServer.upgrade(req, { data: { ip } })) return undefined;
				return new Response("websocket upgrade failed", { status: 400 });
			}
			const file = pages.get(url.pathname);
			if (file === undefined) return new Response("not found", { status: 404 });
			const served = Bun.file(join(PUBLIC_DIR, file));
			if (!(await served.exists())) return new Response("not found", { status: 404 });
			const type = file.endsWith(".js")
				? "text/javascript; charset=utf-8"
				: file.endsWith(".css")
					? "text/css"
					: "text/html; charset=utf-8";
			return new Response(served, { headers: { "content-type": type, "cache-control": "no-store" } });
		},
		websocket: {
			maxPayloadLength: 4 * 1024 * 1024,
			open(ws) {
				clients.set(ws, { ip: ws.data.ip, role: "anon" });
			},
			message(ws, raw) {
				const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					parsed = null;
				}
				if (!isObject(parsed)) return send(ws, { t: "error", code: "bad_json" });
				handleMessage(ws, parsed);
			},
			close(ws) {
				const client = clients.get(ws);
				clients.delete(ws);
				hosts.delete(ws);
				dropSession(ws);
				for (const [sessionId, request] of pending) {
					if (request.peer === ws) {
						pending.delete(sessionId);
						sendHosts({ t: "pending_gone", sessionId });
					}
				}
				log(`socket closed role=${client?.role ?? "anon"}`);
			},
		},
	});
	port = server.port ?? opts.port;

	const baseUrl = `${scheme}://${hostForUrl(opts.hostname)}:${port}`;
	mint("minted");
	const pruner = setInterval(() => {
		const at = now();
		for (const [sessionId, request] of pending) {
			if (at - request.createdAt > pendingTtlMs) {
				pending.delete(sessionId);
				send(request.peer, { t: "pair_denied", reason: "timeout" });
				sendHosts({ t: "pending_gone", sessionId });
			}
		}
	}, 5_000);
	pruner.unref?.();

	return {
		server,
		hostname: opts.hostname,
		port,
		baseUrl,
		hostToken,
		logs,
		codeInfo,
		hostConsoleUrl: () => `${baseUrl}/#t=${hostToken}`,
		stop: () => {
			clearInterval(pruner);
			server.stop(true);
		},
	};
};
