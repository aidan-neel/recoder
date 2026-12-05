import { availableParallelism } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { contentHash } from '../../eval/identity.js';
import { auditCase, auditRealPrCase } from '../../eval/real-pr-audit.js';
import { gitAsync } from '../../eval/real-pr-git.js';
import { parseRealPrManifest, type RealPrCase } from '../../eval/real-pr-manifest.js';
import { readTaskSet } from '../../eval/task-set.js';
import { serverDataDir } from '../../util/data-dir.js';
import { mapLimit } from '../../util/map-limit.js';
import { openFileSlots } from '../../util/open-files.js';
import { slots } from '../../util/slots.js';
import { copyDataset, datasetArchive, datasetFiles } from './dataset-files.js';
import { DATASET_NAME, remoteArchive, type DatasetSource } from './dataset-source.js';

const SHA = /^[a-f0-9]{40}$/;
const DIGEST = z.string().regex(/^[a-f0-9]{64}$/);

const integritySchema = z.object({
	version: z.literal(1),
	manifest: DIGEST,
	cases: z.record(z.string().regex(DATASET_NAME), DIGEST),
	sets: DIGEST
});

type Integrity = z.infer<typeof integritySchema>;

const forgeConfig = /^\[core\]\s+repositoryformatversion = 0\s+filemode = (?:true|false)\s+bare = true\s*$/;

export interface DatasetSummary {
	name: string;
	path: string;
	cases: number;
	bugs: number;
	controls: number;
	holdout: number;
	sets: string[];
	integrity: 'provided' | 'recorded';
}

function store(): string {
	return resolve(serverDataDir(), 'bench', 'datasets');
}

function datasetPath(name: string): string {
	if (!DATASET_NAME.test(name)) throw new Error('Use the dataset name shown by recoder bench dataset list.');

	return join(store(), name);
}

async function json(path: string): Promise<unknown> {
	return JSON.parse(await readFile(path, 'utf8'));
}

/**
 * How long before a hash a file must have last changed for its stamp to vouch for the digest. A filesystem with coarse
 * timestamps could hide an edit made in the same tick as the hash, as Git's "racily clean" index entries can.
 */
const SETTLED_MS = 2_000;

/** Digests from full reads in this process, kept only for files that had settled before they were read. */
const hashed = new Map<string, { stamp: string; digest: string }>();

/** Inode, size and both change times: a rewrite, rename-over or in-place edit changes at least one. */
async function stampOf(path: string) {
	const { ino, size, mtimeMs, ctimeMs } = await lstat(path);

	return { stamp: `${ino}:${size}:${mtimeMs}:${ctimeMs}`, ctimeMs };
}

/** How many files are open for hashing at once across every case: one per core, within a quarter of the open-file limit. */
const hashSlots = slots(openFileSlots(1, 0.25));

function hashFile(path: string) {
	return hashSlots(() => hashOpenFile(path));
}

/** Hashes the whole file. The stamp is taken first, so a change during the read leaves a stamp that no longer matches. */
async function hashOpenFile(path: string) {
	const startedAt = Date.now();
	const { stamp, ctimeMs } = await stampOf(path);
	const hash = new Bun.CryptoHasher('sha256');

	for await (const chunk of Bun.file(path).stream()) hash.update(chunk);

	const digest = hash.digest('hex');

	if (ctimeMs < startedAt - SETTLED_MS) hashed.set(path, { stamp, digest });
	else hashed.delete(path);

	return digest;
}

/**
 * The run fingerprint's digest of a file. A label is hashed without its install-specific repo URL; any other file
 * reuses the digest the dataset check took moments before when the file is unchanged since, else is hashed afresh.
 * Integrity checks always call {@link hashFile} and never read this cache.
 */
async function fingerprintDigest(file: string, path: string) {
	if (file.startsWith('labels/')) return hashPortableLabel(path);

	const known = hashed.get(path);

	if (known && known.stamp === (await stampOf(path)).stamp) return known.digest;

	return hashFile(path);
}

async function hashFiles(root: string, files: string[], portable = false) {
	const digests = await mapLimit(files, availableParallelism(), (file) => {
		const path = join(root, file);

		return portable ? fingerprintDigest(file, path) : hashFile(path);
	});

	const hash = new Bun.CryptoHasher('sha256');

	files.forEach((file, index) => hash.update(`${file}\0${digests[index]}\n`));

	return hash.digest('hex');
}

async function hashPortableLabel(path: string) {
	const { repo: _repo, ...label } = JSON.parse(await readFile(path, 'utf8'));

	return contentHash(label);
}

/** Fingerprint the verified dataset, excluding only checksums tied to the installation and relocated label URLs. */
export async function benchmarkDatasetIdentity(root: string) {
	return hashFiles(
		root,
		(await datasetFiles(root)).filter((file) => file !== 'integrity.json'),
		true
	);
}

/**
 * The blind audit and the deep `git fsck` read the same checksummed forge and neither writes, so they run together;
 * both must pass, and the audit's error is reported first so the message does not depend on which ends first.
 */
async function auditedAndChecked(root: string, entry: RealPrCase, repo: string) {
	const [audit, fsck] = await Promise.allSettled([
		auditCase(root, entry),
		gitAsync(repo, ['fsck', '--strict', '--no-dangling'])
	]);

	if (audit.status === 'rejected') throw audit.reason;
	if (fsck.status === 'rejected') throw fsck.reason;

	return audit.value;
}

async function inspectCase(root: string, entry: RealPrCase, files: string[], installingTo?: string) {
	const forge = `forges/${entry.id}.git`;
	const repo = join(root, forge);
	const labelFile = `labels/${entry.id}.json`;
	const labelPath = join(root, labelFile);

	try {
		if (!files.includes(labelFile)) throw new Error('Missing label file.');
		if (!files.includes(`${forge}/config`)) throw new Error('Missing sanitized forge.');

		const config = await readFile(join(repo, 'config'), 'utf8');

		if (!forgeConfig.test(config)) throw new Error('Unexpected Git configuration in sanitized forge.');
		if ((await readFile(join(repo, 'HEAD'), 'utf8')).trim() !== 'ref: refs/heads/main')
			throw new Error('Expected the forge to point HEAD at main.');

		const { history, metadata } = await auditedAndChecked(root, entry, repo);

		if (
			!SHA.test(history.base) ||
			!SHA.test(history.head) ||
			metadata.defaultBranch !== 'main' ||
			!Array.isArray(metadata.pulls) ||
			metadata.pulls.length !== 1 ||
			!Array.isArray(metadata.issues) ||
			metadata.issues.length !== 0 ||
			metadata.pulls[0]?.number !== 1 ||
			metadata.pulls[0]?.baseSha !== history.base ||
			metadata.pulls[0]?.baseRef !== 'main'
		)
			throw new Error('Forge metadata does not match the sanitized base and head.');

		const label = z
			.object({
				id: z.literal(entry.id),
				codebase: z.literal(entry.source.repo),
				repo: z.string(),
				pull: z.literal(1),
				headSha: z.literal(history.head),
				verified: z.literal(true),
				defects: z.array(z.unknown()),
				holdout: z.boolean().optional()
			})
			.safeParse(await json(labelPath));

		if (
			!label.success ||
			!isDeepStrictEqual(label.data.defects, entry.kind === 'bug' ? entry.defects : []) ||
			!!label.data.holdout !== !!entry.holdout
		)
			throw new Error('Label does not match the manifest or forge head.');

		if (installingTo) {
			label.data.repo = pathToFileURL(join(installingTo, forge)).href;
			await writeFile(labelPath, `${JSON.stringify(label.data, null, '\t')}\n`);
		} else if (label.data.repo !== pathToFileURL(repo).href) {
			throw new Error('Label does not point at its installed forge; reinstall from the dataset source.');
		}
	} catch (error) {
		throw new Error(`${entry.id}: ${error instanceof Error ? error.message : 'Invalid case.'}`, { cause: error });
	}

	return files.filter((file) => file === labelFile || file.startsWith(`${forge}/`));
}

/**
 * Checks one case: its recorded checksum first, so git never reads a forge that changed since install, then the
 * forge and label. A new install records the checksum after the label is rewritten to point at its forge.
 */
async function checkCase(
	root: string,
	entry: RealPrCase,
	files: string[],
	expected: Integrity | null,
	installingTo?: string
) {
	const prefix = `forges/${entry.id}.git/`;
	const caseFiles = files.filter((file) => file === `labels/${entry.id}.json` || file.startsWith(prefix));

	if (expected && expected.cases[entry.id] !== (await hashFiles(root, caseFiles)))
		throw new Error(`${entry.id}: Case checksum does not match; reinstall from a trusted source.`);

	const used = await inspectCase(root, entry, files, installingTo);

	return { id: entry.id, used, digest: installingTo ? await hashFiles(root, caseFiles) : undefined };
}

async function inspectDataset(root: string, install = false): Promise<DatasetSummary> {
	const files = await datasetFiles(root);

	if (!files.includes('manifest.json')) throw new Error('Missing dataset manifest.json.');

	/** Parsed from the bytes that are hashed, so the cases and private markers the audit checks are the checksummed ones. */
	const manifestBytes = await Bun.file(join(root, 'manifest.json')).bytes();
	const manifest = parseRealPrManifest(JSON.parse(new TextDecoder().decode(manifestBytes)));
	const path = install ? datasetPath(manifest.name) : root;
	const hasIntegrity = files.includes('integrity.json');
	const expected = hasIntegrity ? integritySchema.parse(await json(join(root, 'integrity.json'))) : null;
	const sets = files.filter((file) => file.startsWith('sets/'));
	const manifestHash = new Bun.CryptoHasher('sha256').update(manifestBytes).digest('hex');
	const setsHash = await hashFiles(root, sets);

	if (!install && !expected) throw new Error('Missing installed integrity.json; reinstall the dataset.');
	if (expected && (expected.manifest !== manifestHash || expected.sets !== setsHash))
		throw new Error('Dataset manifest or task-set checksum does not match.');

	const integrity: Integrity = { version: 1, manifest: manifestHash, sets: setsHash, cases: {} };
	const consumed = new Set(['manifest.json', 'integrity.json', ...sets]);
	const ids = new Set(manifest.cases.map((entry) => entry.id));
	const names: string[] = [];

	if (expected && Object.keys(expected.cases).length !== ids.size)
		throw new Error('Integrity manifest does not cover exactly the listed cases.');

	for (const file of sets) {
		const name = file.slice('sets/'.length, -'.json'.length);
		const set = readTaskSet(root, name);

		if (new Set(set.tasks).size !== set.tasks.length || set.tasks.some((id) => !ids.has(id)))
			throw new Error(`Task set ${name} has duplicate or unknown cases.`);

		names.push(name);
	}

	/**
	 * Cases start in manifest order, so once one fails, no case after it needs to run: the error thrown is still the
	 * first in the manifest, from this case or from an earlier one that is already running.
	 */
	let failedAt = Infinity;

	const checked = await mapLimit(manifest.cases, availableParallelism(), async (entry, index) => {
		if (index > failedAt) return { id: entry.id, used: [], digest: undefined, error: undefined };

		try {
			return { ...(await checkCase(root, entry, files, expected, install ? path : undefined)), error: undefined };
		} catch (error) {
			failedAt = Math.min(failedAt, index);

			return { id: entry.id, used: [], digest: undefined, error };
		}
	});

	const failed = checked.find((result) => result.error);

	if (failed) throw failed.error;

	for (const { id, used, digest } of checked) {
		for (const file of used) consumed.add(file);
		if (digest) integrity.cases[id] = digest;
	}

	if (files.some((file) => !consumed.has(file))) throw new Error('Dataset contains an unlisted forge or label.');

	if (install)
		await writeFile(join(root, 'integrity.json'), `${JSON.stringify(integrity, null, '\t')}\n`, { mode: 0o600 });

	const bugs = manifest.cases.filter((entry) => entry.kind === 'bug').length;

	return {
		name: manifest.name,
		path,
		cases: ids.size,
		bugs,
		controls: ids.size - bugs,
		holdout: manifest.cases.filter((entry) => entry.holdout).length,
		sets: names,
		integrity: hasIntegrity ? 'provided' : 'recorded'
	};
}

async function exists(path: string) {
	return lstat(path).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') return false;
			throw error;
		}
	);
}

export async function addDataset(source: DatasetSource): Promise<DatasetSummary> {
	const directory =
		source.kind === 'local' &&
		(await lstat(source.path).then(
			(entry) => entry.isDirectory(),
			() => false
		));

	const dest = store();

	await mkdir(dest, { mode: 0o700, recursive: true });

	const staging = await mkdtemp(join(dest, '.import-'));

	try {
		if (source.kind !== 'local') {
			const { url, sha256 } = await remoteArchive(source);

			await datasetArchive(url, staging, sha256);
		} else if (directory) await copyDataset(source.path, staging);
		else await datasetArchive(source.path, staging);

		const children = await readdir(staging);

		const root = (await exists(join(staging, 'manifest.json')))
			? staging
			: children.length === 1 && (await lstat(join(staging, children[0]!))).isDirectory()
				? join(staging, children[0]!)
				: staging;

		const summary = await inspectDataset(root, true);

		if (await exists(summary.path))
			throw new Error(`Dataset ${summary.name} is already installed; verify it or remove it first.`);

		await rename(root, summary.path);

		return summary;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

export async function listDatasets() {
	const directories = await readdir(store(), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return [];
		throw error;
	});

	return directories
		.filter((dir) => dir.isDirectory() && DATASET_NAME.test(dir.name))
		.map((dir) => dir.name)
		.sort();
}

export async function verifyDataset(name: string) {
	const path = datasetPath(name);

	if (!(await exists(path)) || !(await lstat(path)).isDirectory()) throw new Error(`Dataset ${name} is not installed.`);

	return inspectDataset(path);
}

export async function auditDataset(name: string, caseId: string, prompts?: string) {
	const { path } = await verifyDataset(name);
	const result = await auditRealPrCase(path, caseId, prompts);

	return { name, case: result.case, prompts: result.reviewerPrompts.length, passed: true };
}
