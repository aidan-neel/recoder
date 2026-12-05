import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { cp, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addDataset, benchmarkDatasetIdentity, verifyDataset } from '../../../src/cli/bench/dataset';
import { buildRealPrDataset } from '../../../src/eval/real-pr-build';
import { git } from '../../../src/eval/real-pr-git';
import { realPrFixture } from '../../helpers/real-pr-fixture';

let root: string;
let installed: string;
let pristine: string;
let previousDataDir: string | undefined;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'bench-verify-'));
	previousDataDir = process.env.RECODER_DATA_DIR;
	process.env.RECODER_DATA_DIR = join(root, 'data');

	const { sources, dataset, manifest } = await realPrFixture(root, 3);

	await buildRealPrDataset(manifest, sources, dataset);
	installed = (await addDataset({ kind: 'local', path: dataset })).path;
	pristine = join(root, 'pristine');
	await cp(installed, pristine, { recursive: true });
});

afterAll(async () => {
	if (previousDataDir === undefined) delete process.env.RECODER_DATA_DIR;
	else process.env.RECODER_DATA_DIR = previousDataDir;

	await rm(root, { recursive: true, force: true });
});

/** Each test tampers with a fresh copy of the dataset as `dataset add` installed it. */
beforeEach(async () => {
	await rm(installed, { recursive: true, force: true });
	await cp(pristine, installed, { recursive: true });
});

async function walk(directory: string, prefix = ''): Promise<string[]> {
	const entries = await readdir(join(directory, prefix), { withFileTypes: true });

	const nested = entries.map((entry) =>
		entry.isDirectory() ? walk(directory, `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]
	);

	return (await Promise.all(nested)).flat();
}

/** Re-records case-1's checksum over its tampered files, as someone who edits integrity.json by hand would. */
async function reseal() {
	const files = (await walk(installed))
		.filter((file) => file === 'labels/case-1.json' || file.startsWith('forges/case-1.git/'))
		.sort();

	const sha256 = (bytes: Uint8Array | string) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

	const lines = await Promise.all(
		files.map(async (file) => `${file}\0${sha256(await Bun.file(join(installed, file)).bytes())}\n`)
	);

	const integrity = JSON.parse(await readFile(join(installed, 'integrity.json'), 'utf8'));

	integrity.cases['case-1'] = sha256(lines.join(''));
	await writeFile(join(installed, 'integrity.json'), JSON.stringify(integrity));
}

test('verify accepts the dataset as installed', async () => {
	expect((await verifyDataset('fixture')).cases).toBe(3);
});

test('verify rejects a forge file changed after install', async () => {
	await writeFile(join(installed, 'forges', 'case-1.git', 'recoder-forge.json'), '{}');

	await expect(verifyDataset('fixture')).rejects.toThrow('Case checksum does not match');
});

test('verify still runs the blind audit when the changed case checksum is re-recorded', async () => {
	const metadata = join(installed, 'forges', 'case-1.git', 'recoder-forge.json');

	await writeFile(
		metadata,
		JSON.stringify({ ...JSON.parse(await readFile(metadata, 'utf8')), note: 'Private later fix' })
	);

	await reseal();

	await expect(verifyDataset('fixture')).rejects.toThrow('private provenance or fix marker');
});

test('the run fingerprint after a check still sees a forge file edited in place since the check', async () => {
	await verifyDataset('fixture');

	const before = await benchmarkDatasetIdentity(installed);
	const metadata = join(installed, 'forges', 'case-1.git', 'recoder-forge.json');
	const { atime, mtime } = await stat(metadata);
	const text = await readFile(metadata, 'utf8');

	await writeFile(metadata, text.replace('main', 'mian'));
	await utimes(metadata, atime, mtime);

	expect(await benchmarkDatasetIdentity(installed)).not.toBe(before);
});

test('verify reports the first failing case in manifest order when several fail', async () => {
	for (const id of ['case-3', 'case-2'])
		await writeFile(join(installed, 'forges', `${id}.git`, 'recoder-forge.json'), '{}');

	await expect(verifyDataset('fixture')).rejects.toThrow('case-2: Case checksum does not match');
});

/**
 * Unpacks case-1's forge and swaps the bytes of two loose blobs of different sizes: every object name is still one the
 * snapshot holds, so only `git fsck` sees that an object no longer hashes to its name.
 */
async function swapLooseBlobs() {
	const repo = join(installed, 'forges', 'case-1.git');
	const packs = join(repo, 'objects', 'pack');

	for (const file of (await readdir(packs)).filter((name) => name.endsWith('.pack'))) {
		const moved = join(root, file);

		await rename(join(packs, file), moved);
		await rm(join(packs, file.replace(/\.pack$/, '.idx')), { force: true });
		Bun.spawnSync(['git', '-C', repo, 'unpack-objects', '-q'], { stdin: Bun.file(moved) });
		await rm(moved);
	}

	const blobs = git(repo, [
		'cat-file',
		'--batch-all-objects',
		'--batch-check=%(objectname) %(objecttype) %(objectsize)'
	])
		.split('\n')
		.map((line) => line.split(' '))
		.filter(([, type, size]) => type === 'blob' && Number(size) > 0);

	const first = blobs[0]!;
	const other = blobs.find(([, , size]) => size !== first[2])!;
	const path = (name: string) => join(repo, 'objects', name.slice(0, 2), name.slice(2));
	const [bytesA, bytesB] = [await Bun.file(path(first[0]!)).bytes(), await Bun.file(path(other[0]!)).bytes()];

	await rm(path(first[0]!), { force: true });
	await rm(path(other[0]!), { force: true });
	await Bun.write(path(first[0]!), bytesB);
	await Bun.write(path(other[0]!), bytesA);
}

test('verify rejects swapped object contents that only git fsck can see, when the case checksum is re-recorded', async () => {
	await swapLooseBlobs();
	await reseal();

	await expect(verifyDataset('fixture')).rejects.toThrow('git fsck failed');
});
