import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBenchArgs } from '../../../src/cli/bench/bench-args';
import { datasetArchive } from '../../../src/cli/bench/dataset-files';
import { remoteArchive } from '../../../src/cli/bench/dataset-source';

const CENTRAL = 'https://central.recoder.dev';
const PINNED = '46755382d87779d66020e2a6f92dcba7d031bf53d5469f3af2afe52cdf41742f';

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'bench-dataset-source-'));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function add(source: string, ...flags: string[]) {
	const request = parseBenchArgs(['dataset', 'add', source, ...flags], root, '');

	if (request.kind !== 'add') throw new Error(`Expected an add request, got ${request.kind}.`);

	return request.source;
}

/** Answers every fetch with `respond` and records the requested URLs. */
function serve(respond: (url: string) => Response) {
	const requested: string[] = [];

	const stub = spyOn(globalThis, 'fetch').mockImplementation(
		Object.assign(
			async (input: string | URL | Request) => {
				const url = input instanceof Request ? input.url : String(input);

				requested.push(url);

				return respond(url);
			},
			{ preconnect: globalThis.fetch.preconnect }
		)
	);

	return { requested, restore: () => stub.mockRestore() };
}

describe('dataset add sources', () => {
	test('a bare release name installs from the central server', () => {
		expect(add('frontier-pr-v1')).toEqual({ kind: 'central', base: CENTRAL, name: 'frontier-pr-v1' });

		expect(parseBenchArgs(['dataset', 'add', 'frontier-pr-v1'], root, ' http://127.0.0.1:9000/mirror/ ')).toMatchObject(
			{ source: { kind: 'central', base: 'http://127.0.0.1:9000/mirror', name: 'frontier-pr-v1' } }
		);
	});

	test('a local folder with the same name as a release installs from disk', async () => {
		await mkdir(join(root, 'frontier-pr-v1'));

		expect(add('frontier-pr-v1')).toEqual({ kind: 'local', path: join(root, 'frontier-pr-v1') });
		expect(add('./bundle.tar.gz')).toEqual({ kind: 'local', path: join(root, 'bundle.tar.gz') });
	});

	test('central release URLs need no digest, with or without the archive extension', () => {
		for (const url of [`${CENTRAL}/datasets/frontier-pr-v1`, `${CENTRAL}/datasets/frontier-pr-v1.tar.gz`])
			expect(add(url)).toEqual({ kind: 'central', base: CENTRAL, name: 'frontier-pr-v1' });
	});

	test('third-party archive URLs still require --sha256', () => {
		const url = 'https://example.com/datasets/frontier-pr-v1.tar.gz';
		const sha256 = 'a'.repeat(64);

		expect(() => add(url)).toThrow('require --sha256');
		expect(() => add(`${CENTRAL}/datasets/frontier-pr-v1?mirror=1`)).toThrow('require --sha256');
		expect(add(url, '--sha256', sha256)).toEqual({ kind: 'url', url, sha256 });
	});

	test('rejects a malformed central server URL before any download', () => {
		expect(() => parseBenchArgs(['dataset', 'add', 'frontier-pr-v1'], root, 'ftp://mirror')).toThrow(
			'RECODER_CENTRAL_URL'
		);
	});
});

describe('central release digests', () => {
	test('a pinned release rejects archive bytes that differ from its pin, without asking the server', async () => {
		const server = serve(() => new Response(new Uint8Array([1, 2, 3])));

		try {
			const archive = await remoteArchive({ kind: 'central', base: CENTRAL, name: 'frontier-pr-v1' });

			expect(archive).toEqual({ url: `${CENTRAL}/datasets/frontier-pr-v1.tar.gz`, sha256: PINNED });
			expect(server.requested).toEqual([]);
			await expect(datasetArchive(archive.url, root, archive.sha256)).rejects.toThrow('SHA-256 does not match');
		} finally {
			server.restore();
		}
	});

	test('an unlisted release is checked against the digest the server publishes beside it', async () => {
		const digest = 'b'.repeat(64);
		const server = serve(() => new Response(`${digest}  next-pr-v2.tar.gz\n`));

		try {
			expect(await remoteArchive({ kind: 'central', base: CENTRAL, name: 'next-pr-v2' })).toEqual({
				url: `${CENTRAL}/datasets/next-pr-v2.tar.gz`,
				sha256: digest
			});

			expect(server.requested).toEqual([`${CENTRAL}/datasets/next-pr-v2.sha256`]);
		} finally {
			server.restore();
		}
	});

	test('an unknown release fails with the server status instead of downloading anything', async () => {
		const server = serve(() => new Response('missing', { status: 404 }));

		try {
			await expect(remoteArchive({ kind: 'central', base: CENTRAL, name: 'no-such-set' })).rejects.toThrow(
				'No dataset named no-such-set'
			);

			expect(server.requested).toEqual([`${CENTRAL}/datasets/no-such-set.sha256`]);
		} finally {
			server.restore();
		}
	});

	test('--sha256 overrides the pin for a central release', async () => {
		const sha256 = 'c'.repeat(64);

		expect(add('frontier-pr-v1', '--sha256', sha256)).toMatchObject({ sha256 });

		expect(await remoteArchive({ kind: 'central', base: CENTRAL, name: 'frontier-pr-v1', sha256 })).toMatchObject({
			sha256
		});
	});
});
