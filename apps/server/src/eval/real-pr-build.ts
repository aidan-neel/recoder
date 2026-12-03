import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { copyTrees, git } from './real-pr-git';
import { readRealPrManifest, type RealPrCase } from './real-pr-manifest';
import { sourceHeadDate } from './real-pr-dates';
import type { PrLabel, TaskSet } from './task-set';

const author = { name: 'Benchmark', email: 'benchmark@example.invalid' };
const createdAt = '2000-01-01T00:00:00.000Z';

async function writeJson(file: string, data: unknown): Promise<void> {
	await writeFile(file, `${JSON.stringify(data, null, '\t')}\n`, { mode: 0o600, flag: 'wx' });
}

function snapshot(repo: string, tree: string, title: string, base?: string): string {
	const envelope = [
		`tree ${tree}`,
		...(base ? [`parent ${base}`] : []),
		`author ${author.name} <${author.email}> 946684800 +0000`,
		`committer ${author.name} <${author.email}> 946684800 +0000`,
		'',
		title,
		''
	];

	return git(repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], envelope.join('\n'));
}

function checkSource(repo: string, entry: RealPrCase): void {
	const { head, base } = entry.source;

	if (git(repo, ['rev-parse', `${head}^1`]) !== base) throw new Error(`${entry.id}: base is not first parent`);
	if (entry.kind !== 'bug') return;

	if (git(repo, ['rev-parse', `${entry.fix.head}^1`]) !== entry.fix.base)
		throw new Error(`${entry.id}: fix base is not first parent`);

	if (head === entry.fix.head || git(repo, ['merge-base', head, entry.fix.base]) !== head)
		throw new Error(`${entry.id}: introduction does not precede the fix`);

	for (const defect of entry.defects) {
		const lines = git(repo, ['show', `${head}:${defect.file}`]).split('\n');

		if (defect.line > lines.length || (defect.endLine ?? defect.line) > lines.length)
			throw new Error(`${entry.id}: defect line is outside the introduction snapshot`);
	}
}

async function buildCase(root: string, source: string, entry: RealPrCase): Promise<PrLabel> {
	checkSource(source, entry);

	const target = join(root, 'forges', `${entry.id}.git`);

	await mkdir(target);
	git(target, ['init', '--bare', '--initial-branch=main', '--object-format=sha1', '--template=']);

	const trees = [entry.source.base, entry.source.head].map((sha) => git(source, ['rev-parse', `${sha}^{tree}`]));

	await copyTrees(source, target, trees);

	const base = snapshot(target, trees[0]!, 'Base snapshot');
	const head = snapshot(target, trees[1]!, 'Proposed change', base);

	git(target, ['update-ref', 'refs/heads/main', base]);
	git(target, ['update-ref', 'refs/pull/1/head', head]);

	await writeJson(join(target, 'recoder-forge.json'), {
		defaultBranch: 'main',
		pulls: [
			{
				number: 1,
				title: 'Proposed change',
				body: '',
				author: author.name,
				createdAt,
				state: 'open',
				headRef: 'candidate',
				baseRef: 'main',
				baseSha: base
			}
		],
		issues: []
	});

	return {
		id: entry.id,
		codebase: entry.source.repo,
		repo: pathToFileURL(target).href,
		pull: 1,
		headSha: head,
		verified: true,
		defects: entry.kind === 'bug' ? entry.defects : [],
		holdout: entry.holdout
	};
}

/** Source clones stay outside the dataset; only the judge should be given labels and the source manifest. */
export async function buildRealPrDataset(manifestPath: string, sources: string, destination: string): Promise<void> {
	const manifest = await readRealPrManifest(manifestPath);
	const root = resolve(destination);

	await mkdir(root, { mode: 0o700 });

	for (const dir of ['forges', 'labels', 'sets']) await mkdir(join(root, dir));

	for (const entry of manifest.cases) {
		const source = join(sources, entry.source.repo);
		const label = await buildCase(root, source, entry);

		entry.headCommittedAt = sourceHeadDate(source, entry.source.head);
		await writeJson(join(root, 'labels', `${entry.id}.json`), label);
	}

	const set: TaskSet = {
		name: 'real-pr',
		tasks: manifest.cases.filter((entry) => !entry.holdout).map((entry) => entry.id),
		sources: [],
		selectedAt: manifest.selectedAt,
		rule: 'Curated upstream bug introductions with later fixes; clean control changes'
	};

	if (set.tasks.length) await writeJson(join(root, 'sets', 'real-pr.json'), set);
	await writeJson(join(root, 'manifest.json'), manifest);
	await chmod(root, 0o700);
}
