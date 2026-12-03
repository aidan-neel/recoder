import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { git, snapshotsContain } from './real-pr-git';
import { readRealPrManifest, type RealPrCase } from './real-pr-manifest';

export function privateCaseMarkers(entry: RealPrCase) {
	return [
		entry.source.base,
		entry.source.head,
		...(entry.kind === 'bug'
			? [`github.com/${entry.source.repo}/pull/${entry.fix.pull}`, entry.fix.base, entry.fix.head, ...entry.leakMarkers]
			: [])
	];
}

function checkHistory(repo: string) {
	const base = git(repo, ['rev-parse', 'refs/heads/main']);
	const head = git(repo, ['rev-parse', 'refs/pull/1/head']);
	const refs = git(repo, ['for-each-ref', '--format=%(refname)']);
	const commits = git(repo, ['rev-list', '--all', '--parents', '--topo-order']);

	if (refs !== 'refs/heads/main\nrefs/pull/1/head' || commits !== `${head} ${base}\n${base}`)
		throw new Error('Expected exactly one root base and its review head');

	if (git(repo, ['remote']) || git(repo, ['count-objects', '-v']).includes('alternate:'))
		throw new Error('The review forge has a remote or an alternate object store');

	const all = git(repo, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).split('\n').sort();
	const visible = git(repo, ['rev-list', '--all', '--objects', '--no-object-names']).split('\n').sort();

	if (all.join('\n') !== visible.join('\n')) throw new Error('Found Git objects outside the review snapshots');

	return { base, head, refs };
}

/** Dump the forge evidence plus the exact Recoder reviewer prompts, recorded before the harness starts. */
export async function auditRealPrCase(dataset: string, id: string, prompts?: string) {
	const manifest = await readRealPrManifest(join(dataset, 'manifest.json'));
	const entry = manifest.cases.find((candidate) => candidate.id === id);

	if (!entry) throw new Error(`Unknown case: ${id}`);

	const repo = join(dataset, 'forges', `${entry.id}.git`);
	const history = checkHistory(repo);
	const metadata = JSON.parse(await readFile(join(repo, 'recoder-forge.json'), 'utf8'));
	const patch = git(repo, ['diff', '--no-ext-diff', '--no-textconv', history.base, history.head]);
	const messages = git(repo, ['log', '--format=%B', history.head]);
	const trees = [history.base, history.head].map((sha) => git(repo, ['ls-tree', '-r', sha]));

	const reviewerPrompts = prompts
		? await Promise.all(
				(await readdir(prompts))
					.filter((file) => /^reviewer-.*\.txt$/.test(file))
					.sort()
					.map((file) => readFile(join(prompts, file), 'utf8'))
			)
		: [];

	if (prompts && !reviewerPrompts.length) throw new Error('No reviewer prompts were captured');

	const dump = { case: id, history, metadata, trees, patch, messages, reviewerPrompts };
	const exposed = [JSON.stringify(metadata), patch, messages, ...trees, ...reviewerPrompts].join('\n').toLowerCase();

	const markers = privateCaseMarkers(entry);

	if (
		markers.some((marker) => exposed.includes(marker.toLowerCase())) ||
		snapshotsContain(repo, [history.base, history.head], markers)
	)
		throw new Error('A private provenance or fix marker appeared in reviewer-visible evidence');

	return dump;
}
