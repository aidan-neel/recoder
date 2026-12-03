import { createHash } from 'node:crypto';
import {
	Denied,
	limited,
	type RegistryEgressEvent,
	type RegistryEgressPolicy,
	type RegistryFamily
} from './registry-egress';

export type RegistryFetch = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchBytes(
	get: RegistryFetch,
	url: string,
	artifact = false,
	signal = AbortSignal.timeout(12_000)
) {
	const response = await get(url, { redirect: 'error', signal });

	return limited(response, (artifact ? 32 : 16) * 1024 * 1024);
}

export function publishedBy(value: unknown, cutoff: number) {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return false;

	return Date.parse(value) <= cutoff;
}

interface MirrorRequest {
	name?: string;
	version?: string;
	kind: 'metadata' | 'artifact';
	blocked?: boolean;
	lookup: () => Promise<MirrorResponse>;
}

type MirrorResponse =
	| { text: string; contentType: string }
	| { bytes: Uint8Array; digest?: string; format: 'zip' | 'gzip'; version: string };

export async function mirrorResponse(
	policy: RegistryEgressPolicy,
	registry: RegistryFamily,
	request: URL,
	parse: () => MirrorRequest | undefined
) {
	const event: RegistryEgressEvent = { registry, request: 'unsupported', allowed: false, reason: '' };
	let reply: Response;

	try {
		const route = parse();

		if (!route) throw new Denied('Unsupported registry route');

		event.request = route.kind;

		const denied = policy.denyReason ?? policy.deniedRegistries?.[registry];

		if (denied) throw new Denied(denied);

		try {
			policy.auditMetadata(JSON.stringify([decodeURIComponent(request.pathname), route.name, route.version]));
		} catch {
			throw new Denied('Audit rejected request metadata');
		}

		event.package = route.name;
		event.version = route.version;

		if (route.blocked || (route.name && policy.reviewedByRegistry?.[registry]?.includes(route.name)))
			throw new Denied('Reviewed package is blocked');

		const result = await route.lookup();

		if ('bytes' in result) {
			event.version = result.version;
			event.sha256 = createHash('sha256').update(result.bytes).digest('hex');

			if (result.digest !== undefined && event.sha256 !== result.digest) throw new Denied('Archive integrity mismatch');

			try {
				await policy.auditArtifact({
					package: route.name!,
					version: result.version,
					sha256: event.sha256,
					bytes: result.bytes,
					format: result.format,
					registry
				});
			} catch {
				throw new Denied('Artifact leak audit failed');
			}

			reply = new Response(new Uint8Array(result.bytes), { headers: { 'Content-Type': 'application/octet-stream' } });
			event.reason = 'Published before cutoff and archive audited';
		} else {
			try {
				policy.auditMetadata(result.text);
			} catch {
				throw new Denied('Metadata leak audit failed');
			}

			reply = new Response(result.text, { headers: { 'Content-Type': result.contentType } });
			event.reason = 'Filtered by publication date';
		}

		event.allowed = true;
	} catch (error) {
		event.reason = error instanceof Denied ? error.message : 'Registry request failed';
		reply = new Response(event.reason, { status: 403 });
	}

	await policy.log(event);

	return reply;
}
