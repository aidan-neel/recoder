import { existsSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Seatbelt rules that keep the network but cut off the host: `localhost` matches every address of this machine
 * (loopback, LAN, VPN), and unix sockets are denied except the one macOS resolves names through.
 */
export const SEATBELT_HOST_UNREACHABLE = [
	'(deny network-outbound (remote ip "localhost:*"))',
	'(deny network-outbound (remote unix-socket))',
	'(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))'
];

/** SBPL string literal. */
export function sbpl(value: string): string {
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Where `sandbox-exec` is, found on the server's PATH: a command's own PATH may not hold /usr/bin. */
export function sandboxExecPath(): string | null {
	return Bun.which('sandbox-exec') ?? (existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : null);
}

/**
 * Every parent directory of these paths, `/` included. Path walks (mkdir -p,
 * realpath) stat each parent of what's allowed; that reveals nothing, while
 * listing or reading those parents stays denied.
 */
export function ancestors(paths: string[]): string[] {
	const out = new Set<string>();

	for (const path of paths) {
		for (let dir = dirname(path); ; dir = dirname(dir)) {
			out.add(dir);
			if (dir === dirname(dir)) break;
		}
	}

	return [...out].sort();
}
