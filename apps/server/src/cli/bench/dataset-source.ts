import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { usageError } from '../exit.js';

/** A dataset name as the manifest, the install folder and the central server all spell it. */
export const DATASET_NAME = /^[a-z0-9][a-z0-9-]*$/;

const DIGEST = /^[a-f0-9]{64}$/i;
const DEFAULT_CENTRAL = 'https://central.recoder.dev';
const MAX_DIGEST_FILE = 4096;

/** Archive digests of published central releases, so a short name installs pinned bytes without `--sha256`. */
const PINNED: Readonly<Record<string, string>> = {
	'frontier-pr-v1': '46755382d87779d66020e2a6f92dcba7d031bf53d5469f3af2afe52cdf41742f'
};

/** Where `dataset add` reads a dataset from: a local path, a third-party archive URL, or a central release. */
export type DatasetSource =
	| { kind: 'local'; path: string }
	| { kind: 'url'; url: string; sha256: string }
	| { kind: 'central'; base: string; name: string; sha256?: string };

/** Reads `RECODER_CENTRAL_URL` (or the public server) into an http(s) base with no trailing slash. */
function centralBase(value: string | undefined): string {
	const raw = value?.trim() || DEFAULT_CENTRAL;
	const url = URL.canParse(raw) ? new URL(raw) : null;

	if (!url || !/^https?:$/.test(url.protocol) || url.search || url.hash || url.username || url.password)
		throw usageError(`RECODER_CENTRAL_URL must be a plain http(s) URL, such as ${DEFAULT_CENTRAL}.`);

	return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** The release a URL names when it is `<central>/datasets/<name>` or `<central>/datasets/<name>.tar.gz`. */
function centralName(input: string, base: string): string | undefined {
	if (!URL.canParse(input)) throw usageError(`${input} is not a valid dataset URL.`);

	const url = new URL(input);
	const path = `${url.origin}${url.pathname}`;
	const prefix = `${base}/datasets/`;

	if (url.search || url.hash || !path.startsWith(prefix)) return undefined;

	const name = path.slice(prefix.length).replace(/\.tar\.gz$/, '');

	return DATASET_NAME.test(name) ? name : undefined;
}

/**
 * Resolves the `dataset add` argument. A path that exists on disk always wins, so a local folder named like a release
 * still installs from disk. A bare name otherwise means that central release. Only third-party URLs need `--sha256`.
 */
export function datasetSource(
	input: string,
	sha256: string | undefined,
	cwd: string,
	centralUrl: string | undefined
): DatasetSource {
	if (sha256 !== undefined && !DIGEST.test(sha256)) throw usageError('--sha256 takes a 64-character hex digest.');

	const path = resolve(cwd, input);
	const remote = /^https?:\/\//i.test(input);

	if (!remote && (existsSync(path) || !DATASET_NAME.test(input))) {
		if (sha256) throw usageError('--sha256 is only used for remote dataset archives.');

		return { kind: 'local', path };
	}

	const base = centralBase(centralUrl);
	const name = remote ? centralName(input, base) : input;

	if (name) return { kind: 'central', base, name, sha256: sha256?.toLowerCase() };
	if (!sha256) throw usageError('Remote dataset archives require --sha256 <expected archive digest>.');

	return { kind: 'url', url: input, sha256: sha256.toLowerCase() };
}

/** Reads at most a few KiB of a digest file, since the server that sends it is outside our control. */
async function digestFile(response: Response): Promise<string> {
	const chunks: Uint8Array[] = [];
	let length = 0;

	for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
		length += chunk.byteLength;
		if (length > MAX_DIGEST_FILE) throw new Error('The published dataset digest file is too large.');
		chunks.push(chunk);
	}

	return Buffer.concat(chunks).toString('utf8');
}

/** The digest the central server publishes beside an archive, as `sha256sum` prints it. */
async function publishedDigest(base: string, name: string): Promise<string> {
	const url = `${base}/datasets/${name}.sha256`;
	const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });

	if (response.status === 404)
		throw new Error(
			`No dataset named ${name} exists in this folder or at ${base}. Check the name, or pass a path such as ./${name}.`
		);
	if (!response.ok || !response.body) throw new Error(`Could not read ${url} (HTTP ${response.status}).`);

	const digest = /^([a-f0-9]{64})(?:\s|$)/i.exec((await digestFile(response)).trim())?.[1];

	if (!digest) throw new Error(`${url} does not start with a SHA-256 digest.`);

	return digest.toLowerCase();
}

/** The archive URL and the digest its bytes must match: `--sha256`, then a pinned release, then the published digest. */
export async function remoteArchive(source: Exclude<DatasetSource, { kind: 'local' }>) {
	if (source.kind === 'url') return { url: source.url, sha256: source.sha256 };

	return {
		url: `${source.base}/datasets/${source.name}.tar.gz`,
		sha256: source.sha256 ?? PINNED[source.name] ?? (await publishedDigest(source.base, source.name))
	};
}
