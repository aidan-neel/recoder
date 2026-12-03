import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { pack, type Header } from 'tar-stream';
import { parseBenchArgs } from '../../../src/cli/bench/bench-args';
import { benchmarkDatasetIdentity } from '../../../src/cli/bench/dataset';
import { datasetArchive, unpackDataset } from '../../../src/cli/bench/dataset-files';
import { readRealPrManifest } from '../../../src/eval/real-pr-manifest';

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'bench-dataset-'));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function compressed(entries: (Partial<Header> & { name: string; contents?: string })[]) {
	const tar = pack();
	const chunks: Buffer[] = [];

	const writing = pipeline(
		tar,
		createGzip(),
		new Writable({
			write(chunk: Buffer, _encoding, callback) {
				chunks.push(chunk);
				callback();
			}
		})
	);

	for (const { contents, ...header } of entries) tar.entry(header, contents ?? '');
	tar.finalize();
	await writing;

	return Readable.from(chunks);
}

describe('dataset archives', () => {
	test('checks the externally supplied digest against downloaded archive bytes', async () => {
		const chunks: Buffer[] = [];

		for await (const chunk of await compressed([{ name: 'manifest.json', contents: '{}' }])) chunks.push(chunk);

		const bytes = new Uint8Array(Buffer.concat(chunks));
		const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

		const download = spyOn(globalThis, 'fetch').mockImplementation(
			Object.assign(async () => new Response(bytes), { preconnect: globalThis.fetch.preconnect })
		);

		try {
			const source = 'https://example.com/bundle.tar.gz';
			const other = await mkdtemp(join(root, 'mismatch-'));

			await expect(datasetArchive(source, other, '0'.repeat(64))).rejects.toThrow('SHA-256 does not match');
			await datasetArchive(source, root, digest);
			expect(await Bun.file(join(root, 'manifest.json')).text()).toBe('{}');
		} finally {
			download.mockRestore();
		}
	});

	test('extracts benchmark data without unpacking the legacy relocation script', async () => {
		const manifest = '{"version":1}';

		await unpackDataset(
			await compressed([
				{ name: 'relocate-labels.py', contents: 'excluded' },
				{ name: 'dataset/manifest.json', contents: manifest }
			]),
			root
		);

		expect(await readdir(root)).toEqual(['dataset']);
		expect(await Bun.file(join(root, 'dataset/manifest.json')).text()).toBe(manifest);
	});

	test.each(['../manifest.json', '/manifest.json', 'dataset/../manifest.json', 'dataset\\manifest.json'])(
		'rejects the unsafe archive path %s',
		async (name) => {
			await expect(unpackDataset(await compressed([{ name, contents: '{}' }]), root)).rejects.toThrow(
				'Invalid dataset archive entry'
			);

			expect(await readdir(root)).toEqual([]);
		}
	);

	test.each(['symlink', 'link'] as const)('rejects a %s before it can redirect extraction', async (type) => {
		await expect(
			unpackDataset(
				await compressed([
					{ name: 'dataset', type, linkname: '../outside' },
					{ name: 'dataset/manifest.json', contents: '{}' }
				]),
				root
			)
		).rejects.toThrow('Invalid dataset archive entry');

		expect(await readdir(root)).toEqual([]);
	});
});

test('rejects an unsupported dataset manifest version', async () => {
	const path = join(root, 'manifest.json');

	await writeFile(
		path,
		JSON.stringify({
			version: 2,
			name: 'fixture',
			selectedAt: '2025-01-01T00:00:00Z',
			cases: [
				{
					id: 'case-001',
					kind: 'control',
					source: { repo: 'owner/repo', pull: 1, base: 'a'.repeat(40), head: 'b'.repeat(40) }
				}
			]
		})
	);

	await expect(readRealPrManifest(path)).rejects.toThrow('version');
});

test('dataset identity ignores relocated labels and installed checksums but includes forge content', async () => {
	const installed = async (name: string) => {
		const path = join(root, name);
		const forge = join(path, 'forges', 'case-1.git', 'recoder-forge.json');

		await mkdir(join(path, 'forges', 'case-1.git'), { recursive: true });
		await mkdir(join(path, 'labels'));
		await writeFile(forge, '{}');
		await writeFile(join(path, 'labels', 'case-1.json'), JSON.stringify({ repo: `file://${path}`, defects: [] }));
		await writeFile(join(path, 'integrity.json'), name);

		return { path, forge };
	};

	const first = await installed('first');
	const second = await installed('second');
	const fingerprint = await benchmarkDatasetIdentity(first.path);

	expect(await benchmarkDatasetIdentity(second.path)).toBe(fingerprint);
	await writeFile(second.forge, '{"pulls":[]}');
	expect(await benchmarkDatasetIdentity(second.path)).not.toBe(fingerprint);
});

describe('bench dataset arguments', () => {
	test('resolves local paths but leaves HTTP archives remote', () => {
		expect(parseBenchArgs(['dataset', 'add', './bundle.tar.gz'], root)).toEqual({
			kind: 'add',
			source: join(root, 'bundle.tar.gz')
		});

		const url = 'https://example.com/bundle.tar.gz';
		const sha256 = 'a'.repeat(64);

		expect(() => parseBenchArgs(['dataset', 'add', url], root)).toThrow('require --sha256');

		expect(parseBenchArgs(['dataset', 'add', url, '--sha256', sha256], root)).toEqual({
			kind: 'add',
			source: url,
			sha256
		});
	});

	test('does not accept unrelated flags or trailing positionals', () => {
		expect(() => parseBenchArgs(['dataset', 'list', '--prompts', 'out'], root)).toThrow('unknown flag');
		expect(() => parseBenchArgs(['dataset', 'verify', 'dataset', 'extra'], root)).toThrow('Use dataset add');
	});
});
