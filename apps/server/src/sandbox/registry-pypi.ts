import { Denied, type RegistryEgressPolicy } from './registry-egress';
import { fetchBytes, mirrorResponse, publishedBy, type RegistryFetch } from './registry-mirror';

const PYPI = 'https://pypi.org';
const ARTIFACTS = 'files.pythonhosted.org';
const FILE = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]*\.(?:whl|tar\.gz|zip)$/;
const SIMPLE_JSON = 'application/vnd.pypi.simple.v1+json';

export const PYPI_ROUTE = '/-/recoder-pypi/';

export function pythonPackageName(name: string) {
	return name.toLowerCase().replace(/[-_.]+/g, '-');
}

interface PythonFile {
	filename: string;
	url: string;
	upload_time_iso_8601?: string;
	digests?: { sha256?: string };
	yanked?: boolean;
	requires_python?: string | null;
}

async function pythonReleases(name: string, cutoff: number, get: RegistryFetch) {
	const project = JSON.parse((await fetchBytes(get, `${PYPI}/pypi/${name}/json`)).toString('utf8')) as {
		info?: { name?: string };
		releases?: Record<string, PythonFile[]>;
	};

	if (pythonPackageName(project.info?.name ?? '') !== name) throw new Denied('Registry returned a different package');

	return Object.entries(project.releases ?? {}).flatMap(([version, files]) =>
		files.flatMap((file) => {
			if (
				!FILE.test(file.filename) ||
				!publishedBy(file.upload_time_iso_8601, cutoff) ||
				!file.digests?.sha256 ||
				!/^[a-f0-9]{64}$/.test(file.digests.sha256)
			)
				return [];

			const url = new URL(file.url);

			if (
				url.origin !== `https://${ARTIFACTS}` ||
				url.username ||
				url.password ||
				url.search ||
				url.hash ||
				!/^\/packages\/[a-zA-Z0-9/]+\/[a-zA-Z0-9_.+%-]+$/.test(url.pathname) ||
				decodeURIComponent(url.pathname.split('/').at(-1)!) !== file.filename
			)
				return [];

			return [{ ...file, version, url: url.href, digest: file.digests.sha256 }];
		})
	);
}

function wantsJson(accept: string) {
	let json = 0;
	let html = 0;

	for (const entry of accept.toLowerCase().split(',')) {
		const [type, ...parameters] = entry.split(';').map((part) => part.trim());
		const q = parameters.find((part) => part.startsWith('q='));
		const weight = q ? Number(q.slice(2)) : 1;

		if (!(weight > 0 && weight <= 1)) continue;
		if (type === SIMPLE_JSON) json = Math.max(json, weight);
		if (type === 'text/html' || type === 'application/vnd.pypi.simple.v1+html') html = Math.max(html, weight);
	}

	return json > 0 && json >= html;
}

export function pypiGateway(policy: RegistryEgressPolicy, url: URL, get: RegistryFetch, accept = '') {
	return mirrorResponse(policy, 'pypi', url, () => {
		const match = /^(simple|files)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\/([^/]+))?\/?$/.exec(
			url.pathname.slice(PYPI_ROUTE.length)
		);

		if (!match) return;

		const kind = match[1];
		const name = match[2]!;
		const segment = match[3];
		const file = segment && decodeURIComponent(segment);

		if (kind === 'simple' ? file : !file || !FILE.test(file)) return;

		return {
			name,
			kind: file ? 'artifact' : 'metadata',
			async lookup() {
				const releases = await pythonReleases(name, Date.parse(policy.cutoff), get);

				if (file) {
					const matches = releases.filter((entry) => entry.filename === file);
					const match = matches[0];

					if (matches.length !== 1 || !match) throw new Denied('Release has no permitted publication proof');

					return {
						bytes: await fetchBytes(get, match.url, true),
						digest: match.digest,
						format: file.endsWith('.tar.gz') ? 'gzip' : 'zip',
						version: match.version
					};
				}

				if (!releases.length) throw new Denied('No permitted releases with publication proof');

				const files = releases.map((release) => ({
					filename: release.filename,
					url: `${policy.origin}${PYPI_ROUTE}files/${name}/${encodeURIComponent(release.filename)}`,
					hashes: { sha256: release.digest },
					'requires-python': release.requires_python ?? null,
					yanked: !!release.yanked
				}));

				if (!wantsJson(accept)) {
					const links = files.map((file) => {
						const href = Bun.escapeHTML(`${file.url}#sha256=${file.hashes.sha256}`);

						const requires = file['requires-python']
							? ` data-requires-python="${Bun.escapeHTML(file['requires-python'])}"`
							: '';

						const yanked = file.yanked ? ' data-yanked=""' : '';

						return `<a href="${href}"${requires}${yanked}>${Bun.escapeHTML(file.filename)}</a>`;
					});

					return {
						contentType: 'text/html; charset=utf-8',
						text: `<!doctype html><html><head><title>${name}</title></head><body>${links.join('\n')}</body></html>`
					};
				}

				return {
					contentType: SIMPLE_JSON,
					text: JSON.stringify({ meta: { 'api-version': '1.0' }, name, files })
				};
			}
		};
	});
}
