import { createHash } from 'node:crypto';

const NPM = 'https://registry.npmjs.org';
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.+-]+)?$/;
const MAX_METADATA = 16 * 1024 * 1024;
const MAX_ARTIFACT = 32 * 1024 * 1024;
const REQUEST_TIMEOUT = 12_000;

export type RegistryFamily = 'npm' | 'pypi' | 'cargo' | 'go' | 'toolchain';

type Artifact = {
	package: string;
	version: string;
	sha256: string;
	bytes: Uint8Array;
	format?: 'gzip' | 'zip';
	registry?: RegistryFamily;
};

export interface RegistryEgressEvent {
	lookup?: 'private-marker' | 'upstream-repository' | 'pull-number';
	registry?: RegistryFamily;
	package?: string;
	version?: string;
	request: 'metadata' | 'artifact' | 'unsupported';
	allowed: boolean;
	reason: string;
	sha256?: string;
}

export interface RegistryEgressPolicy {
	cutoff: string;
	reviewedPackages: readonly string[];
	reviewedByRegistry?: Partial<Record<RegistryFamily, readonly string[]>>;
	deniedRegistries?: Partial<Record<RegistryFamily, string>>;
	denyReason?: string;
	origin: string;
	auditMetadata(text: string): void;
	detectLookup?(target: string, authority: string): RegistryEgressEvent['lookup'];
	auditArtifact(artifact: Artifact): Promise<void>;
	log(event: RegistryEgressEvent): Promise<void>;
}

type Json = Record<string, unknown>;

function object(value: unknown): Json {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

function target(path: string) {
	const match = /^\/([^/]+(?:\/[^/]+)?)(?:\/-\/([^/]+)\.tgz)?$/.exec(path);

	if (!match) return;

	const name = decodeURIComponent(match[1]!).toLowerCase();
	const file = match[2];
	const prefix = name.split('/').at(-1) + '-';
	const version = file?.startsWith(prefix) ? file.slice(prefix.length) : undefined;

	if (PACKAGE.test(name) && (!file || (version && VERSION.test(version)))) return { name, version };
}

export class Denied extends Error {}

export async function limited(response: Response, limit: number) {
	if (!response.ok || !response.body) throw new Denied('Registry response unavailable or redirected');

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;

	try {
		for (;;) {
			const { done, value } = await reader.read();

			if (done) break;
			size += value.byteLength;
			if (size > limit) throw new Denied('Registry response exceeds size limit');
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
	}

	return Buffer.concat(chunks, size);
}

async function packageVersions(
	name: string,
	cutoff: number,
	get: (url: string, init: RequestInit) => Promise<Response>
) {
	const response = await get(`${NPM}/${encodeURIComponent(name)}`, {
		redirect: 'error',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT),
		headers: { Accept: 'application/json' }
	});

	const meta = object(JSON.parse((await limited(response, MAX_METADATA)).toString('utf8')));
	const versions = object(meta.versions);
	const time = object(meta.time);

	if (meta.name !== name) throw new Denied('Registry returned a different package');

	return Object.entries(versions).flatMap(([version, raw]) => {
		const record = object(raw);
		const stamp = time[version];
		const published = typeof stamp === 'string' ? Date.parse(stamp) : NaN;
		const { tarball, integrity } = object(record.dist);
		const archive = `${name}/-/${name.split('/').at(-1)}-${version}.tgz`;

		if (
			!VERSION.test(version) ||
			record.name !== name ||
			record.version !== version ||
			!Number.isFinite(published) ||
			published > cutoff ||
			tarball !== `${NPM}/${archive}` ||
			typeof integrity !== 'string' ||
			!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)
		)
			return [];

		const fields = [
			'name',
			'version',
			'dependencies',
			'optionalDependencies',
			'peerDependencies',
			'peerDependenciesMeta',
			'bundleDependencies',
			'bin',
			'engines',
			'os',
			'cpu',
			'libc'
		];

		const manifest = Object.fromEntries(
			fields.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]])
		);

		return [{ version, published, archive, integrity, manifest }];
	});
}

/** A registry mirror, not a forward proxy: only fixed, typed registry operations may reach upstream. */
export function npmRegistryGateway(
	policy: RegistryEgressPolicy,
	get: (url: string, init: RequestInit) => Promise<Response> = fetch
) {
	const cutoff = Date.parse(policy.cutoff);
	const reviewed = new Set(policy.reviewedPackages.map((name) => name.toLowerCase()));

	if (!Number.isFinite(cutoff)) throw new Error('Registry egress requires a valid case head date.');

	return async (request: Request) => {
		let name: string | undefined;
		let version: string | undefined;
		let kind: RegistryEgressEvent['request'] = 'unsupported';
		let sha256: string | undefined;
		let response: Response;
		let reason: string;

		try {
			const url = new URL(request.url);
			const route = request.method === 'GET' && !url.search ? target(url.pathname) : undefined;

			if (!route) throw new Denied('Unsupported registry route');

			({ name, version } = route);
			kind = version ? 'artifact' : 'metadata';

			if (policy.denyReason || policy.deniedRegistries?.npm) {
				name = undefined;
				version = undefined;
				throw new Denied(policy.denyReason ?? policy.deniedRegistries?.npm);
			}

			try {
				policy.auditMetadata(JSON.stringify(route));
			} catch {
				name = undefined;
				version = undefined;
				throw new Denied('Audit rejected request metadata');
			}

			if (reviewed.has(name)) throw new Denied('Reviewed package is blocked');

			const releases = await packageVersions(name, cutoff, get);

			if (version) {
				const match = releases.find((entry) => entry.version === version);

				if (!match) throw new Denied('Release has no permitted publication proof');

				const upstream = await get(`${NPM}/${match.archive}`, {
					redirect: 'error',
					signal: AbortSignal.timeout(REQUEST_TIMEOUT)
				});

				const bytes = await limited(upstream, MAX_ARTIFACT);
				const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

				if (integrity !== match.integrity) throw new Denied('Archive integrity mismatch');

				sha256 = createHash('sha256').update(bytes).digest('hex');

				try {
					await policy.auditArtifact({ package: name, version, sha256, bytes });
				} catch {
					throw new Denied('Artifact leak audit failed');
				}

				response = new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'application/octet-stream' } });
				reason = 'Published before cutoff and archive audited';
			} else {
				if (!releases.length) throw new Denied('No permitted releases with publication proof');

				const latest = releases
					.filter((entry) => /^\d+\.\d+\.\d+$/.test(entry.version))
					.sort((a, b) => b.published - a.published)[0];

				const versions = Object.fromEntries(
					releases.map(({ version, archive, integrity, manifest }) => [
						version,
						{ ...manifest, dist: { integrity, tarball: `${policy.origin}/${archive}` } }
					])
				);

				const json = JSON.stringify({ name, versions, 'dist-tags': latest ? { latest: latest.version } : {} });

				try {
					policy.auditMetadata(json);
				} catch {
					throw new Denied('Metadata leak audit failed');
				}

				response = new Response(json, { headers: { 'Content-Type': 'application/json' } });
				reason = 'Filtered by publication date';
			}
		} catch (error) {
			reason = error instanceof Denied ? error.message : 'Registry request failed';
			response = new Response(reason, { status: 403 });
		}

		await policy.log({ package: name, version, request: kind, allowed: response.ok, reason, sha256 });

		return response;
	};
}
