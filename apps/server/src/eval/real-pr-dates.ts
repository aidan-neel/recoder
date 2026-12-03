import { rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { git } from './real-pr-git';
import { readRealPrManifest } from './real-pr-manifest';

export function sourceHeadDate(source: string, sha: string): string {
	return new Date(git(source, ['show', '-s', '--format=%cI', sha])).toISOString();
}

/** Enrich a private dataset before packaging or installing it; never rewrite a review forge. */
export async function recoverRealPrDates(dataset: string, sources: string) {
	if (await Bun.file(join(dataset, 'integrity.json')).exists())
		throw new Error('Recover dates in the private dataset source, then reinstall to record its new integrity hash.');

	const path = join(dataset, 'manifest.json');
	const manifest = await readRealPrManifest(path);

	for (const entry of manifest.cases) {
		const source = join(sources, entry.source.repo);
		const forge = join(dataset, 'forges', `${entry.id}.git`);
		const upstreamTree = git(source, ['rev-parse', `${entry.source.head}^{tree}`]);
		const snapshotTree = git(forge, ['rev-parse', 'refs/pull/1/head^{tree}']);

		if (upstreamTree !== snapshotTree)
			throw new Error(`${entry.id}: upstream head does not match the review snapshot.`);

		entry.headCommittedAt = sourceHeadDate(source, entry.source.head);
	}

	const temporary = `${path}.${randomUUID()}.tmp`;

	await writeFile(temporary, `${JSON.stringify(manifest, null, '\t')}\n`, { mode: 0o600, flag: 'wx' });
	await rename(temporary, path);

	return manifest.cases.length;
}
