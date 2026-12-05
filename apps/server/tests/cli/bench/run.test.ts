import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBenchRunArgs } from '../../../src/cli/bench/bench-run-args';
import { otherPackageNames, packageNames, validateNetworkDates } from '../../../src/cli/bench/case-network';
import { git } from '../../../src/eval/real-pr-git';
import { orderedCases } from '../../../src/cli/bench/dashboard-view';
import { restoreCases, type BenchCase } from '../../../src/cli/bench/run-cases';
import { benchCaseResult } from '../../../src/cli/bench/run-results';
import { benchExecution, createBenchState, readBenchState, savePrivateJson } from '../../../src/cli/bench/run-state';
import { benchmarkRollup } from '../../../src/eval/benchmark-rollup';

let root: string;
let previousDataDir: string | undefined;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'bench-run-'));
	previousDataDir = process.env.RECODER_DATA_DIR;
	process.env.RECODER_DATA_DIR = root;
});

afterEach(async () => {
	if (previousDataDir === undefined) delete process.env.RECODER_DATA_DIR;
	else process.env.RECODER_DATA_DIR = previousDataDir;
	await rm(root, { recursive: true, force: true });
});

test('selects a custom subset when given case ids', () => {
	expect(parseBenchRunArgs(['--only', 'case-001, case-002'], root)).toMatchObject({
		subset: 'custom',
		only: ['case-001', 'case-002']
	});
});

test.each(['none', 'No-Limit', 'UNLIMITED', 'no limit'])('--budget-cap %s runs with no spend cap', (value) => {
	expect(parseBenchRunArgs(['--budget-cap', value], root).budgetCap).toBeNull();
});

test.each(['0', '-3', 'abc', '', 'Infinity'])('--budget-cap %p is refused as neither dollars nor no limit', (value) => {
	expect(() => parseBenchRunArgs([`--budget-cap=${value}`], root)).toThrow(
		'--budget-cap must be a positive dollar amount'
	);
});

test('--mode current is refused, since benchmark runs no longer offer it', () => {
	expect(() => parseBenchRunArgs(['--mode', 'current'], root)).toThrow('--mode');
	expect(parseBenchRunArgs(['--mode', 'scoped-specialist'], root).mode).toBe('scoped-specialist');
});

test('a checkpoint saved in the removed current mode is refused with how to go on', async () => {
	await savePrivateJson(join(root, 'state.json'), {
		version: 1,
		startedAt: new Date().toISOString(),
		config: { mode: 'current' }
	});

	await expect(readBenchState(root)).rejects.toThrow('Start a new run.');
});

test('a run saved with no spend cap resumes with no spend cap', async () => {
	const { directory } = await createBenchState({
		dataset: 'fixture',
		datasetDigest: 'a'.repeat(64),
		subset: 'full',
		cases: ['case-001'],
		mode: 'native',
		reviewer: 'codex:fixture',
		judge: 'claude-code:fixture',
		concurrency: 1,
		budgetCap: null
	});

	expect((await readBenchState(directory)).config.budgetCap).toBeNull();
});

test('operator execution kill switch overrides an enabled run or checkpoint', () => {
	expect(benchExecution(true, 'off')).toBe(false);
	expect(benchExecution(true, 'on')).toBe(true);
	expect(benchExecution(false, 'on')).toBe(false);
});

test('network preflight rejects only selected cases with missing original head dates', async () => {
	const source = { repo: 'example/fixture', pull: 1, base: 'a'.repeat(40), head: 'b'.repeat(40) };
	const dated = { id: 'case-001', kind: 'control', source, headCommittedAt: '2025-01-01T00:00:00Z' };

	await savePrivateJson(join(root, 'manifest.json'), {
		version: 1,
		name: 'fixture',
		selectedAt: dated.headCommittedAt,
		cases: [dated, { id: 'case-002', kind: 'control', source }]
	});

	await expect(validateNetworkDates(root, ['case-001'])).resolves.toBeUndefined();

	await expect(validateNetworkDates(root, ['case-001', 'case-002'])).rejects.toThrow(
		'--network requires recovered original head commit dates for: case-002.'
	);
});

test('network policy identifies BOM-prefixed names and flags unreadable package manifests', async () => {
	git(root, ['init', '-b', 'main']);
	await writeFile(join(root, 'package.json'), '\uFEFF{"name":"reviewed"}');
	git(root, ['add', 'package.json']);

	const commit = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture'];

	git(root, commit);
	git(root, ['update-ref', 'refs/pull/1/head', 'HEAD']);
	expect(packageNames(root)).toEqual({ reviewedPackages: ['reviewed'], unreadable: false });

	git(root, ['switch', '-c', 'review-head']);
	await writeFile(join(root, 'package.json'), '{');
	git(root, ['add', 'package.json']);
	git(root, commit);
	git(root, ['update-ref', 'refs/pull/1/head', 'HEAD']);
	expect(packageNames(root)).toEqual({ reviewedPackages: ['reviewed'], unreadable: true });
});

test('registry policy keeps renamed crates and Python packages blocked on both snapshots', async () => {
	git(root, ['init', '-b', 'main']);

	const commit = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture'];

	await writeFile(join(root, 'Cargo.toml'), '[package]\nname = "old-crate"\n');
	await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "Old_Package"\n');
	await writeFile(join(root, 'go.mod'), 'module "example.org/old/v2" // fixture\n');
	git(root, ['add', '-A']);
	git(root, commit);
	git(root, ['switch', '-c', 'review-head']);
	await writeFile(join(root, 'Cargo.toml'), '[package]\nname = "new-crate"\n');
	await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "New.Package"\n');
	await writeFile(join(root, 'go.mod'), 'module example.org/New/v3\n');
	git(root, ['add', '-A']);
	git(root, commit);
	git(root, ['update-ref', 'refs/pull/1/head', 'HEAD']);

	expect(otherPackageNames(root)).toEqual({
		reviewedByRegistry: {
			pypi: ['old-package', 'new-package'],
			cargo: ['old-crate', 'new-crate'],
			go: ['example.org/old', 'example.org/new']
		},
		deniedRegistries: {}
	});
});

test('a failed case counts its labeled bug as missed, but a queued case does not', () => {
	const label = {
		id: 'case-001',
		codebase: 'fixture',
		repo: 'file:///fixture',
		pull: 1,
		verified: true,
		headSha: 'a'.repeat(40),
		defects: [
			{
				id: 'bug',
				kind: 'bug' as const,
				file: 'app.ts',
				line: 1,
				category: 'logic',
				title: '',
				description: '',
				fix: ''
			}
		]
	};

	const entry: BenchCase = { id: label.id, status: 'failed', step: 'Worker failed', events: [] };

	expect(
		benchmarkRollup([
			benchCaseResult(entry, label),
			benchCaseResult({ ...entry, id: 'case-002', status: 'queued' }, label)
		])
	).toMatchObject({ attemptedPrRuns: 1, scoredPrRuns: 0, labeledBugs: 1, matchedBugs: 0 });
});

test('allows verbose results without overriding resumed run settings', () => {
	expect(parseBenchRunArgs(['--resume', 'run', '--verbose'], root)).toMatchObject({
		resume: join(root, 'run'),
		verbose: true
	});
});

test('moves active work above completed and queued cases without changing their input order', () => {
	const statuses = ['queued', 'done', 'judging', 'failed', 'reviewing', 'queued'] as const;
	const cases: BenchCase[] = statuses.map((status, i) => ({ id: String(i), status, step: '', events: [] }));

	expect(orderedCases(cases).map(({ id }) => id)).toEqual(['2', '4', '1', '3', '0', '5']);
	expect(cases.map(({ status }) => status)).toEqual([...statuses]);
});

test.each(
	[
		['--only', '../case-001'],
		['--only', 'case-001,case-001'],
		['--subset', 'custom'],
		['--budget-cap', 'Infinity'],
		['--concurrency', '17'],
		['--resume', 'run', '--reviewer', 'codex:model']
	].map((argv) => ({ argv }))
)('refuses invalid run arguments ($argv)', ({ argv }) => {
	expect(() => parseBenchRunArgs(argv, root)).toThrow();
});

test('restores completed cases and queues cases without a saved result, each with its spend from the ledger', async () => {
	const { directory, state } = await createBenchState({
		dataset: 'fixture',
		datasetDigest: 'a'.repeat(64),
		subset: 'full',
		cases: ['case-001', 'case-002'],
		mode: 'native',
		reviewer: 'codex:fixture',
		judge: 'claude-code:fixture',
		concurrency: 1,
		budgetCap: 10
	});

	const completed = join(directory, 'case-001');

	await mkdir(completed);

	await writeFile(
		join(completed, 'egress.ndjson'),
		[
			{ request: 'metadata', allowed: true, package: 'dep', reason: 'Filtered by publication date' },
			{ request: 'artifact', allowed: false, package: 'dep', reason: 'Artifact leak audit failed' }
		]
			.map((event) => JSON.stringify(event))
			.join('\n') + '\n'
	);

	await savePrivateJson(join(completed, 'result.json'), {
		id: 'case-001',
		runs: [{ score: { matched: [] }, findings: [] }]
	});

	const tokens = { inputTokens: 5, cachedInputTokens: 0, outputTokens: 3 };

	const ledger = [
		{ type: 'start', id: 'a', stage: 'reviewer', run: 'bench/case-001', reserveUsd: 1 },
		{ type: 'finish', id: 'a', outcome: 'ok', catalogUsd: 0.25, tokens },
		{ type: 'start', id: 'b', stage: 'reviewer', run: 'bench/case-002', reserveUsd: 1 },
		{ type: 'finish', id: 'b', outcome: 'ok', catalogUsd: 0.5, tokens }
	];

	await writeFile(join(directory, 'usage.ndjson'), ledger.map((row) => `${JSON.stringify(row)}\n`).join(''));

	const restored = await readBenchState(directory);

	expect(restored).toEqual(state);

	expect(await restoreCases(directory, restored.config.cases, join(directory, 'usage.ndjson'))).toMatchObject([
		{ id: 'case-001', status: 'done', findings: 0, network: { allowed: 1, denied: 1 }, tokens: 8, cost: 0.25 },
		{ id: 'case-002', status: 'queued', tokens: 8, cost: 0.5 }
	]);
});
