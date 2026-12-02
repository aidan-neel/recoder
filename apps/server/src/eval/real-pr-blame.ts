import { git } from './real-pr-git';

const sourceFile = /\.(?:[cm]?[jt]sx?|py|go|rs)$/i;

const testFile =
	/(?:^|\/)(?:tests?|specs?|fixtures|testdata|__tests__)(?:\/|$)|(?:^|[._/-])(?:test|tests|spec)(?=[._/-])/i;

function removedRanges(patch: string): { file: string; start: number; count: number }[] {
	const ranges = [];
	let file = '';

	for (const line of patch.split('\n')) {
		if (line.startsWith('diff --git ')) file = '';
		if (line.startsWith('--- a/')) file = line.slice(6).trimEnd();

		const range = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);

		if (!file || !range || !sourceFile.test(file) || testFile.test(file)) continue;

		const count = Number(range[2] ?? '1');

		if (count) ranges.push({ file, start: Number(range[1]), count });
	}

	return ranges;
}

/** SZZ candidates, not ground truth: inspect the blamed change to confirm it actually introduced the bug. */
export function blameFix(repo: string, fix: string) {
	if (!/^[a-f0-9]{40}$/.test(fix)) throw new Error('Expected a full fix commit SHA');

	const base = git(repo, ['rev-parse', `${fix}^1`]);
	const patch = git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--unified=0', base, fix, '--']);

	return removedRanges(patch).flatMap(({ file, start, count }) =>
		git(repo, ['blame', '-w', '--line-porcelain', '-L', `${start},${start + count - 1}`, base, '--', file])
			.split('\n')
			.flatMap((entry) => {
				const line = /^([a-f0-9]{40}) (\d+) (\d+)(?: \d+)?$/.exec(entry);

				return line ? [{ head: line[1], introductionLine: Number(line[2]), fixBaseLine: Number(line[3]), file }] : [];
			})
	);
}
