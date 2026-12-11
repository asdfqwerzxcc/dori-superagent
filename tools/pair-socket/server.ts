import { createPairServer } from "./src/app.ts";
import { pickLanAddress, validateBindHost } from "./src/lan-ip.ts";
import { loadOrCreateTls } from "./src/tls-cert.ts";

const DEFAULT_PORT = 13773;

type Args = {
	host?: string | undefined;
	port?: number | undefined;
	tlsCert?: string | undefined;
	tlsKey?: string | undefined;
	http: boolean;
};

const parseArgs = (argv: readonly string[]): Args => {
	const parsed: Args = { http: false };
	const need = (index: number, name: string): string => {
		const value = argv[index + 1];
		if (value === undefined) throw new Error(`${name} needs a value`);
		return value;
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--host") {
			parsed.host = need(i, arg);
			i += 1;
		} else if (arg === "--port") {
			parsed.port = Number(need(i, arg));
			i += 1;
		} else if (arg === "--tls-cert") {
			parsed.tlsCert = need(i, arg);
			i += 1;
		} else if (arg === "--tls-key") {
			parsed.tlsKey = need(i, arg);
			i += 1;
		} else if (arg === "--http") {
			parsed.http = true;
		} else if (arg === "--help" || arg === "-h") {
			console.log("usage: bun run tools/pair-socket/server.ts [--host <LAN-IP>] [--port <port>]");
			console.log("       [--tls-cert cert.pem --tls-key key.pem] [--http]");
			process.exit(0);
		} else {
			throw new Error(`unknown argument: ${arg}`);
		}
	}
	return parsed;
};

const main = (): void => {
	const args = parseArgs(Bun.argv.slice(2));
	const host = validateBindHost(args.host ?? process.env["PAIR_SOCKET_HOST"] ?? pickLanAddress());
	const port = args.port ?? Number(process.env["PAIR_SOCKET_PORT"] ?? DEFAULT_PORT);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${port}`);

	const tls = args.http ? undefined : loadOrCreateTls(host, { certPath: args.tlsCert, keyPath: args.tlsKey });
	const app = createPairServer({ hostname: host, port, tls, log: (line) => console.log(line) });
	const info = app.codeInfo();

	console.log("");
	console.log(`pair-socket listening on ${app.baseUrl} (interface ${host} only)`);
	console.log(`  share with the other device: ${info?.url ?? "(no code)"}`);
	console.log(`  open on this device to approve: ${app.hostConsoleUrl()}`);
	console.log(`  code expires at ${info ? new Date(info.expiresAt).toLocaleTimeString() : "n/a"} · Ctrl+C to stop`);
	if (tls === undefined) {
		console.log("  WARNING: --http disables the secure context browsers need for WebCrypto; use it for scripts only.");
	} else {
		console.log("  the certificate is self-signed: accept the browser warning once per device.");
	}
	console.log("");

	const shutdown = (): void => {
		console.log("\npair-socket stopped");
		app.stop();
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
};

main();
