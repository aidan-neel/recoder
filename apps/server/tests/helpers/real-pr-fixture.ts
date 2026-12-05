import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../../src/eval/real-pr-git';

/**
 * A real-PR source repo (base, buggy head, later fix) and a manifest that selects it as `count` cases (`case-1` on),
 * under `root`.
 */
export async function realPrFixture(root: string, count = 1) {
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
			cases: Array.from({ length: count }, (_, index) => ({
				id: `case-${index + 1}`,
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
			}))
		})
	);

	return { sources, source, dataset, manifest, prompts, head, fix };
}
