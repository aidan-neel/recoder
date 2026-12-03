import { TtlCache } from '../util/ttl-cache';
import { Denied, limited, type RegistryEgressPolicy } from './registry-egress';
import { fetchBytes, mirrorResponse, type RegistryFetch } from './registry-mirror';

export const GO_ROUTE = '/-/recoder-go/';

const PROXY = 'https://proxy.golang.org/cached-only';
const INDEX = 'https://index.golang.org/index';
const PAGE_SIZE = 2_000;
const MAX_PAGES = 24;
const MODULE = /^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+(?:\/(?:[a-z0-9_~.-]|![a-z])+)*$/;
const VERSION = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+incompatible)?$/;
const indexPages = new TtlCache<GoIndexEntry[]>(60 * 60 * 1000, 128);
const proofs = new TtlCache<GoVersionInfo>(60 * 60 * 1000, 1024, 30_000);
const simulated = new WeakMap<RegistryFetch, { pages: typeof indexPages; proofs: typeof proofs }>();

interface GoIndexEntry {
	Path: string;
	Version: string;
	Timestamp: string;
}

interface GoVersionInfo {
	Version: string;
	Time: string;
}

function timestamp(value: unknown) {
	if (typeof value !== 'string') return;

	const match = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d{1,9}))?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
	const ms = Date.parse(value);

	if (!match || !Number.isFinite(ms)) return;

	return BigInt(ms) * 1_000_000n + BigInt((match[1] ?? '').padEnd(9, '0').slice(3));
}

function goCaches(get: RegistryFetch) {
	if (get === fetch) return { pages: indexPages, proofs };

	const cache = simulated.get(get) ?? {
		pages: new TtlCache<GoIndexEntry[]>(60 * 60 * 1000, 128),
		proofs: new TtlCache<GoVersionInfo>(60 * 60 * 1000, 1024, 30_000)
	};

	simulated.set(get, cache);

	return cache;
}

async function goArchive(url: string, get: RegistryFetch) {
	const signal = AbortSignal.timeout(12_000);
	const response = await get(url, { redirect: 'manual', signal });
	const location = response.headers.get('location');

	if (response.status === 302 && location) {
		await response.body?.cancel();

		const redirect = new URL(location);

		if (
			redirect.origin !== 'https://storage.googleapis.com' ||
			redirect.username ||
			redirect.password ||
			redirect.hash ||
			!/^\/proxy-golang-org-prod\/[a-zA-Z0-9_~.!:%+-]+\.zip$/.test(redirect.pathname)
		)
			throw new Denied('Unsupported Go archive redirect');

		return fetchBytes(get, redirect.href, true, signal);
	}

	return limited(response, 32 * 1024 * 1024);
}

async function indexPage(since: string, get: RegistryFetch, signal: AbortSignal): Promise<GoIndexEntry[]> {
	const body = await fetchBytes(get, `${INDEX}?since=${encodeURIComponent(since)}&limit=${PAGE_SIZE}`, false, signal);
	const text = body.toString('utf8').trim();

	return text ? text.split('\n').map((line) => JSON.parse(line) as GoIndexEntry) : [];
}

async function proveAvailability(cutoff: string, module: string, infoUrl: string, version: string, get: RegistryFetch) {
	const { pages, proofs } = goCaches(get);

	return proofs.get(`${infoUrl}\n${cutoff}`, async () => {
		const signal = AbortSignal.timeout(12_000);
		const raw = JSON.parse((await fetchBytes(get, infoUrl, false, signal)).toString('utf8')) as GoVersionInfo;
		const until = timestamp(cutoff);
		const revision = timestamp(raw.Time);

		if (raw.Version !== version || revision === undefined || until === undefined || revision > until)
			throw new Denied('Go release has no permitted publication proof');

		let since = new Date(Date.parse(raw.Time) - 1).toISOString();

		/** A revision time only bounds the search; the Index event is the publication proof. */
		for (let i = 0; i < MAX_PAGES; i++) {
			if (signal.aborted) break;

			const entries = await pages.get(since, () => indexPage(since, get, signal));
			let previous = timestamp(since)!;

			for (const entry of entries) {
				const indexed = timestamp(entry.Timestamp);

				if (indexed === undefined || indexed < previous) throw new Denied('Invalid Go Index response');
				if (indexed > until) throw new Denied('Go release has no permitted publication proof');
				if (entry.Path === module && entry.Version === version) return { Version: version, Time: raw.Time };

				previous = indexed;
			}

			const last = entries.at(-1);

			if (entries.length < PAGE_SIZE || !last || previous <= timestamp(since)!) break;
			since = last.Timestamp;
		}

		throw new Denied('Go release has no permitted publication proof within the index search limit');
	});
}

export function goPackageBase(name: string) {
	return name
		.toLowerCase()
		.replace(/\/v\d+$/, '')
		.replace(/^(gopkg\.in\/.*)\.v\d+(?:-unstable)?$/, '$1');
}

export function goGateway(policy: RegistryEgressPolicy, url: URL, get: RegistryFetch) {
	return mirrorResponse(policy, 'go', url, () => {
		const match = /^(.+)\/@v\/([^/]+)\.(info|mod|zip)$/.exec(decodeURIComponent(url.pathname.slice(GO_ROUTE.length)));

		if (!match) return;

		const [, escaped = '', version = '', type] = match;

		if (
			!MODULE.test(escaped) ||
			escaped.split('/').some((part) => part === '.' || part === '..') ||
			!VERSION.test(version)
		)
			return;

		const name = escaped.replace(/!([a-z])/g, (_, letter: string) => letter.toUpperCase());
		const base = goPackageBase(name);
		const path = `${PROXY}/${escaped}/@v/${version}`;
		const blocked = policy.reviewedByRegistry?.go?.some((own) => base === own || base.startsWith(own + '/'));

		return {
			name,
			version,
			blocked,
			kind: type === 'zip' ? 'artifact' : 'metadata',
			async lookup() {
				const info = await proveAvailability(policy.cutoff, name, `${path}.info`, version, get);

				if (type === 'info') return { text: JSON.stringify(info), contentType: 'application/json' };

				if (type === 'zip') return { bytes: await goArchive(`${path}.zip`, get), format: 'zip', version };

				const bytes = await fetchBytes(get, `${path}.mod`);

				return { text: bytes.toString('utf8'), contentType: 'text/plain' };
			}
		};
	});
}
