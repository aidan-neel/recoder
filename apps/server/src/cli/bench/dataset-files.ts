import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { extract } from 'tar-stream';
import { openBackupFile } from '../../storage/backups/archive.js';

const MAX_BYTES = 2 * 1024 ** 3;
const MAX_ENTRIES = 100_000;
const ID = '[a-z0-9][a-z0-9-]*';
const PACK = 'objects/pack/pack-[a-f0-9]{40}\\.(?:idx|pack|rev)';

const FORGE = new RegExp(
	`^forges/${ID}\\.git/(?:HEAD|config|recoder-forge\\.json|refs/heads/main|refs/pull/1/head|objects/[a-f0-9]{2}/[a-f0-9]{38}|${PACK})$`
);

const JSON_FILE = new RegExp(`^(?:labels|sets)/${ID}\\.json$`);

function isDatasetFile(path: string): boolean {
	return path === 'manifest.json' || path === 'integrity.json' || JSON_FILE.test(path) || FORGE.test(path);
}

function safeName(name: string): boolean {
	return name.split('/').every((part) => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..');
}

function ignoreFile(name: string): boolean {
	return name === 'README-dataset.txt' || name === 'relocate-labels.py';
}

function archiveFile(name: string): string | null {
	if (ignoreFile(name)) return null;

	const slash = name.indexOf('/');
	const nested = slash === -1 ? '' : name.slice(slash + 1);

	if (isDatasetFile(name) || isDatasetFile(nested)) return name;

	throw new Error(`Unexpected dataset archive file: ${JSON.stringify(name)}.`);
}

/** Extract regular files only, with no tar permissions, links, devices, or scripts restored. */
export async function unpackDataset(input: Readable, destination: string): Promise<void> {
	const tar = extract();
	const seen = new Set<string>();
	let bytes = 0;

	tar.on('entry', (header, stream, next) => {
		const add = async () => {
			const name = header.name.replace(/\/$/, '');
			const size = header.size ?? 0;

			bytes += size;
			if (
				!safeName(name) ||
				seen.has(name) ||
				seen.size >= MAX_ENTRIES ||
				bytes > MAX_BYTES ||
				!Number.isSafeInteger(size) ||
				size < 0 ||
				header.linkname ||
				(header.type !== 'file' && (header.type !== 'directory' || size !== 0))
			)
				throw new Error(`Invalid dataset archive entry: ${JSON.stringify(header.name)}.`);

			seen.add(name);

			if (header.type === 'directory') return;

			const relative = archiveFile(name);

			if (relative === null) {
				await pipeline(stream, new Writable({ write: (_chunk, _encoding, done) => done() }));

				return;
			}

			const path = join(destination, relative);

			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			await pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
		};

		void add().then(
			() => next(),
			(error: Error) => tar.destroy(error)
		);
	});

	await pipeline(input, createGunzip(), tar);
}

/** Use the same allowlist for an unpacked directory as for an archive. */
export async function datasetFiles(root: string): Promise<string[]> {
	const result: string[] = [];
	let entries = 0;
	let bytes = 0;

	const walk = async (directory: string) => {
		for (const name of await readdir(join(root, directory))) {
			const relative = directory ? `${directory}/${name}` : name;

			if (!safeName(relative) || ++entries > MAX_ENTRIES) throw new Error('Invalid dataset directory layout.');

			const info = await lstat(join(root, relative));

			if (info.isDirectory()) await walk(relative);
			else if (info.isFile() && (isDatasetFile(relative) || ignoreFile(relative))) {
				bytes += info.size;
				if (bytes > MAX_BYTES) throw new Error('Dataset exceeds the size limit.');
				if (!ignoreFile(relative)) result.push(relative);
			} else throw new Error(`Unexpected dataset file: ${JSON.stringify(relative)}.`);
		}
	};

	await walk('');

	return result.sort();
}

export async function copyDataset(source: string, destination: string): Promise<void> {
	for (const relative of await datasetFiles(source)) {
		const target = join(destination, relative);
		const { handle } = await openBackupFile(join(source, relative), MAX_BYTES);

		try {
			await mkdir(dirname(target), { recursive: true, mode: 0o700 });
			await pipeline(handle.createReadStream(), createWriteStream(target, { flags: 'wx', mode: 0o600 }));
		} finally {
			await handle.close();
		}
	}
}

export async function datasetArchive(source: string, destination: string, sha256?: string): Promise<void> {
	if (/^https?:\/\//i.test(source)) {
		if (!sha256 || !/^[a-f0-9]{64}$/i.test(sha256))
			throw new Error('Remote dataset archives require an expected SHA-256 digest from a trusted source.');

		const response = await fetch(source, { signal: AbortSignal.timeout(10 * 60_000) });

		if (!response.ok || !response.body)
			throw new Error(`Could not download dataset archive (HTTP ${response.status}).`);

		const body = response.body as unknown as AsyncIterable<Uint8Array>;
		const hash = new Bun.CryptoHasher('sha256');
		let length = 0;

		async function* checked() {
			for await (const chunk of body) {
				length += chunk.byteLength;
				if (length > MAX_BYTES) throw new Error('Dataset archive exceeds the size limit.');
				hash.update(chunk);
				yield chunk;
			}

			if (hash.digest('hex') !== sha256!.toLowerCase()) throw new Error('Dataset archive SHA-256 does not match.');
		}

		return unpackDataset(Readable.from(checked()), destination);
	}

	const { handle } = await openBackupFile(source, MAX_BYTES);

	try {
		await unpackDataset(handle.createReadStream(), destination);
	} finally {
		await handle.close();
	}
}
