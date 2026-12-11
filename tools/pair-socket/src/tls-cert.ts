import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type TlsMaterial = { readonly cert: string; readonly key: string };

export type TlsSources = { readonly certPath?: string | undefined; readonly keyPath?: string | undefined };

const cacheRoot = (): string => join(homedir(), ".cache", "pair-socket");

// Browsers only expose WebCrypto on a secure context, so the LAN pages are served over HTTPS with a
// self-signed certificate generated once per address; the user accepts the warning on each device.
const generate = (lanIp: string, certPath: string, keyPath: string): void => {
	const result = spawnSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"3650",
			"-keyout",
			keyPath,
			"-out",
			certPath,
			"-subj",
			"/CN=pair-socket",
			"-addext",
			`subjectAltName=IP:${lanIp}`,
		],
		{ encoding: "utf8" },
	);
	if (result.error !== undefined || result.status !== 0) {
		throw new Error(
			[
				"could not run openssl to create a self-signed certificate for the LAN page.",
				"create one yourself and pass it in:",
				`  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=pair-socket" -addext "subjectAltName=IP:${lanIp}" -keyout key.pem -out cert.pem`,
				"  bun run tools/pair-socket/server.ts --tls-cert cert.pem --tls-key key.pem",
			].join("\n"),
		);
	}
};

export const loadOrCreateTls = (lanIp: string, sources: TlsSources = {}): TlsMaterial => {
	if (sources.certPath !== undefined || sources.keyPath !== undefined) {
		if (sources.certPath === undefined || sources.keyPath === undefined) {
			throw new Error("--tls-cert and --tls-key must be given together");
		}
		return { cert: readFileSync(sources.certPath, "utf8"), key: readFileSync(sources.keyPath, "utf8") };
	}
	const dir = cacheRoot();
	const certPath = join(dir, `cert-${lanIp.replace(/[^0-9a-z]/gi, "_")}.pem`);
	const keyPath = join(dir, `key-${lanIp.replace(/[^0-9a-z]/gi, "_")}.pem`);
	if (!existsSync(certPath) || !existsSync(keyPath)) {
		mkdirSync(dir, { recursive: true });
		generate(lanIp, certPath, keyPath);
		writeFileSync(keyPath, readFileSync(keyPath), { mode: 0o600 });
	}
	return { cert: readFileSync(certPath, "utf8"), key: readFileSync(keyPath, "utf8") };
};
