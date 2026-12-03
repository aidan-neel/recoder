import { Denied, type RegistryEgressPolicy } from './registry-egress';
import { fetchBytes, mirrorResponse, publishedBy, type RegistryFetch } from './registry-mirror';

const CRATE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/;
const INDEX = 'https://index.crates.io';
const API = 'https://crates.io/api/v1/crates';
const DOWNLOAD = 'https://static.crates.io/crates';

export const CARGO_ROUTE = '/-/recoder-cargo/';

function indexKey(name: string) {
	if (name.length <= 2) return `${name.length}/${name}`;
	if (name.length === 3) return `3/${name[0]}/${name}`;

	return `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

async function crateReleases(name: string, cutoff: number, get: RegistryFetch) {
	const project = JSON.parse((await fetchBytes(get, `${API}/${name}`)).toString('utf8')) as {
		crate?: { id?: string };
		versions?: { crate?: string; num: string; created_at: string; checksum: string }[];
	};

	const canonical = project.crate?.id;

	if (!canonical || !CRATE.test(canonical) || canonical.toLowerCase() !== name)
		throw new Denied('Registry returned a different package');

	const releases = new Map(
		(project.versions ?? [])
			.filter(
				({ crate, num, created_at, checksum }) =>
					crate === canonical && VERSION.test(num) && publishedBy(created_at, cutoff) && /^[a-f0-9]{64}$/.test(checksum)
			)
			.map((release) => [release.num, release.checksum])
	);

	return { canonical, releases };
}

export function cargoGateway(policy: RegistryEgressPolicy, url: URL, get: RegistryFetch) {
	return mirrorResponse(policy, 'cargo', url, () => {
		const path = url.pathname.slice(CARGO_ROUTE.length);

		if (path === 'index/config.json')
			return {
				kind: 'metadata',
				async lookup() {
					return {
						text: JSON.stringify({ dl: `${policy.origin}${CARGO_ROUTE}files/{crate}/{version}` }),
						contentType: 'application/json'
					};
				}
			};

		const artifact = /^files\/([^/]+)\/([^/]+)$/.exec(path);
		const index = path.startsWith('index/') ? path.slice('index/'.length) : undefined;
		const name = artifact?.[1]?.toLowerCase() ?? index?.split('/').at(-1);
		const version = artifact?.[2];

		if (!name || !CRATE.test(name) || (version ? !VERSION.test(version) : index !== indexKey(name.toLowerCase())))
			return;

		return {
			name,
			version,
			kind: version ? 'artifact' : 'metadata',
			async lookup() {
				const { canonical, releases } = await crateReleases(name, Date.parse(policy.cutoff), get);

				if (version) {
					const digest = releases.get(version);

					if (!digest) throw new Denied('Release has no permitted publication proof');

					return {
						bytes: await fetchBytes(get, `${DOWNLOAD}/${canonical}/${canonical}-${version}.crate`, true),
						digest,
						version,
						format: 'gzip'
					};
				}

				if (!releases.size) throw new Denied('No permitted releases with publication proof');

				const body = (await fetchBytes(get, `${INDEX}/${indexKey(name)}`)).toString('utf8');

				const lines = body
					.trim()
					.split('\n')
					.filter((line) => {
						const { name: crate, vers, cksum } = JSON.parse(line);

						return typeof crate === 'string' && crate.toLowerCase() === name && releases.get(vers) === cksum && !!cksum;
					});

				if (!lines.length) throw new Denied('No permitted releases with publication proof');

				return { text: lines.join('\n') + '\n', contentType: 'text/plain' };
			}
		};
	});
}
