import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './real-pr-git';
import type { RealPrCase } from './real-pr-manifest';
import type { PrLabel } from './task-set';

function excerpt(repo: string, sha: string, path: string, anchors: readonly number[]): string {
	let contents: string;

	try {
		contents = git(repo, ['show', `${sha}:${path}`]);
	} catch {
		return '(file unavailable at this revision)';
	}

	const lines = contents.split('\n');
	const wanted = new Set<number>();

	for (const anchor of anchors) {
		for (let line = Math.max(1, anchor - 32); line <= Math.min(lines.length, anchor + 32); line++) wanted.add(line);
	}

	return [...wanted]
		.sort((a, b) => a - b)
		.map((line) => `${line}| ${lines[line - 1]}`)
		.join('\n')
		.slice(0, 12_000);
}

export function adjudicationContext(
	label: PrLabel,
	entry: RealPrCase,
	sources: string | null,
	anchors: ReadonlyMap<string, readonly number[]>
) {
	if (!/^[a-f0-9]{40,64}$/.test(label.headSha)) throw new Error(`${label.id}: expected a full snapshot SHA`);

	const repo = fileURLToPath(label.repo);
	const head = label.headSha;
	const base = git(repo, ['rev-parse', `${head}^1`]);
	const paths = [...anchors.keys()];

	const fix =
		entry.kind === 'bug' && sources
			? git(join(sources, entry.source.repo), [
					'diff',
					'--no-ext-diff',
					'--no-textconv',
					entry.fix.base,
					entry.fix.head
				])
			: entry.kind === 'control'
				? '(control: no known fix)'
				: '(upstream fix snapshot not included in this dataset)';

	return {
		headContext: paths.map((path) => ({
			path,
			head: excerpt(repo, head, path, anchors.get(path)!),
			base: excerpt(repo, base, path, anchors.get(path)!)
		})),
		proposedDiff: git(repo, [
			'--literal-pathspecs',
			'diff',
			'--no-ext-diff',
			'--no-textconv',
			base,
			head,
			'--',
			...paths
		]).slice(0, 30_000),
		privateLabels: label.defects,
		privateFix: fix.slice(0, 30_000)
	};
}
