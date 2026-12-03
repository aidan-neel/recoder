import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditRealPrCase } from '../../src/eval/real-pr-audit';
import { blameFix } from '../../src/eval/real-pr-blame';
import { buildRealPrDataset } from '../../src/eval/real-pr-build';
import { recoverRealPrDates } from '../../src/eval/real-pr-dates';
import { git } from '../../src/eval/real-pr-git';
import { readRealPrManifest } from '../../src/eval/real-pr-manifest';
import { readLabels, readTaskSet } from '../../src/eval/task-set';

let root: string | undefined;

afterEach(async () => {
	if (root) await rm(root, { recursive: true, force: true });
});

async function fixture() {
	root = await mkdtemp(join(tmpdir(), 'recoder-real-pr-'));

	const sources = join(root, 'sources');
	const source = join(sources, 'fixture', 'sample');
	const dataset = join(root, 'dataset');
	const manifest = join(root, 'source-manifest.json');
	const prompts = join(root, 'prompts');

	await mkdir(source, { recursive: true });
	await mkdir(prompts);
	git(source, ['init', '--initial-branch=main', '--template=']);
	git(source, ['config', 'user.name', 'Fixture']);
	git(source, ['config', 'user.email', 'fixture@example.invalid']);

	async function commit(text: string, title: string) {
		await writeFile(join(source, 'app.ts'), text);
		git(source, ['add', 'app.ts']);
		git(source, ['commit', '-m', title]);

		return git(source, ['rev-parse', 'HEAD']);
	}

	const base = await commit('export const max = 20;\n', 'Starting point');
	const head = await commit('export const max = -20;\n', 'Private introduction description');
	const fix = await commit('export const max = 22;\n', 'Private later fix');

	git(source, ['tag', 'future-fix']);
	git(source, ['remote', 'add', 'origin', 'https://github.com/fixture/sample']);

	await Bun.write(
		manifest,
		JSON.stringify({
			version: 1,
			name: 'fixture',
			selectedAt: '2026-01-02T00:00:00.000Z',
			cases: [
				{
					id: 'case-1',
					kind: 'bug',
					source: { repo: 'fixture/sample', base, head },
					fix: { pull: 20, base: head, head: fix, mergedAt: '2026-01-01T00:00:00.000Z' },
					defects: [
						{
							id: 'a',
							kind: 'bug',
							category: 'correctness',
							file: 'app.ts',
							line: 1,
							title: 'Bad cap',
							description: 'The cap is negative',
							fix: 'Make it positive'
						}
					],
					leakMarkers: ['Private later fix', 'export const max = 22;']
				}
			]
		})
	);

	return { sources, source, dataset, manifest, prompts, head, fix };
}

test('imports the blamed introduction as two new commits without copying the fix or its objects', async () => {
	const { sources, source, dataset, manifest, head, fix } = await fixture();

	expect(blameFix(source, fix)).toEqual([{ file: 'app.ts', head, introductionLine: 1, fixBaseLine: 1 }]);
	await buildRealPrDataset(manifest, sources, dataset);

	const audited = await auditRealPrCase(dataset, 'case-1');

	expect(audited.history.head).not.toBe(head);
	expect(audited.patch).toContain('+export const max = -20;');
	expect(audited.patch).not.toContain('22;');
	expect(readLabels(dataset)[0]?.defects[0]?.title).toBe('Bad cap');
	expect(readTaskSet(dataset, 'real-pr').tasks).toEqual(['case-1']);
});

test('the audit refuses a captured reviewer prompt with fix details', async () => {
	const { sources, dataset, manifest, prompts } = await fixture();

	await buildRealPrDataset(manifest, sources, dataset);
	await writeFile(join(prompts, 'reviewer-first.txt'), 'Private later fix');

	await expect(auditRealPrCase(dataset, 'case-1', prompts)).rejects.toThrow('private provenance or fix marker');
});

test('recovers the original committer date into the private manifest without changing the blind head', async () => {
	const { sources, source, dataset, manifest, head } = await fixture();

	await buildRealPrDataset(manifest, sources, dataset);

	const installedManifest = join(dataset, 'manifest.json');
	const forge = join(dataset, 'forges', 'case-1.git');
	const blindDate = git(forge, ['show', '-s', '--format=%cI', 'refs/pull/1/head']);

	await writeFile(installedManifest, await Bun.file(manifest).text());
	expect(await recoverRealPrDates(dataset, sources)).toBe(1);

	expect((await readRealPrManifest(installedManifest)).cases[0]?.headCommittedAt).toBe(
		new Date(git(source, ['show', '-s', '--format=%cI', head])).toISOString()
	);

	expect(git(forge, ['show', '-s', '--format=%cI', 'refs/pull/1/head'])).toBe(blindDate);
});
