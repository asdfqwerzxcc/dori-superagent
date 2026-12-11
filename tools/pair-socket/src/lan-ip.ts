import { networkInterfaces } from "node:os";

// Binding a wildcard address would expose the socket on every interface, so it is refused outright.
const WILDCARD = new Set(["0.0.0.0", "::", "[::]", ""]);

export type LanCandidate = { readonly address: string; readonly family: "IPv4" | "IPv6" };

export const listLanAddresses = (): LanCandidate[] => {
	const found: LanCandidate[] = [];
	for (const [name, entries] of Object.entries(networkInterfaces())) {
		if (/^(loopback|docker|br-|veth|virbr)/i.test(name)) continue;
		for (const entry of entries ?? []) {
			if (entry.internal) continue;
			found.push({ address: entry.address, family: entry.family as "IPv4" | "IPv6" });
		}
	}
	const isPrivate = (address: string): boolean =>
		/^10\./.test(address) ||
		/^192\.168\./.test(address) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(address) ||
		/^fe80:/i.test(address) ||
		/^f[cd][0-9a-f]{2}:/i.test(address);
	return found.sort(
		(a, b) => Number(isPrivate(b.address)) - Number(isPrivate(a.address)) || (a.family < b.family ? -1 : 1),
	);
};

export const pickLanAddress = (): string => {
	const candidates = listLanAddresses();
	const picked = candidates.find((c) => c.family === "IPv4") ?? candidates[0];
	if (picked === undefined) {
		throw new Error(
			"No LAN interface address found. Pass --host <your-LAN-IP> (or PAIR_SOCKET_HOST) explicitly; 0.0.0.0 is refused.",
		);
	}
	return picked.address;
};

export const validateBindHost = (host: string): string => {
	const trimmed = host.trim();
	if (WILDCARD.has(trimmed)) {
		throw new Error(
			`Refusing to bind ${host}: pair-socket binds one explicit interface address, never all interfaces.`,
		);
	}
	const known = Object.values(networkInterfaces())
		.flatMap((entries) => entries ?? [])
		.some((entry) => entry.address === trimmed);
	if (!known) throw new Error(`Refusing to bind ${host}: it is not an address of this machine.`);
	return trimmed;
};

export const hostForUrl = (host: string): string => (host.includes(":") ? `[${host}]` : host);
