import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBenchRunArgs } from '../../../src/cli/bench/bench-run-args';
import { restoreCases } from '../../../src/cli/bench/run-cases';
import { createBenchState, readBenchState, savePrivateJson } from '../../../src/cli/bench/run-state';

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

test('restores completed cases and queues cases without a saved result', async () => {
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

	await savePrivateJson(join(completed, 'result.json'), {
		id: 'case-001',
		runs: [{ score: { matched: [] }, findings: [] }]
	});

	const restored = await readBenchState(directory);

	expect(restored).toEqual(state);

	expect(await restoreCases(directory, restored.config.cases, join(directory, 'usage.ndjson'))).toMatchObject([
		{ id: 'case-001', status: 'done', findings: 0 },
		{ id: 'case-002', status: 'queued' }
	]);
});
