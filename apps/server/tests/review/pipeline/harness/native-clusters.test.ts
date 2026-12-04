import { expect, test } from 'bun:test';
import { consolidateFindings } from '../../../../src/review/pipeline/consolidate-merge';
import { createRun, poolContext } from '../../../../src/review/pipeline/harness/context';
import { reviewClusters } from '../../../../src/review/pipeline/harness/native-clusters';
import { applyUnitResult } from '../../../../src/review/pipeline/harness/unit-result';
import { parseReviewerOutput, type ReviewerOutput } from '../../../../src/review/pipeline/reviewer';
import { unitRecord, type ReviewUnit } from '../../../../src/review/pipeline/units';
import { addedFile, finding, NOTHING } from '../harness-fixtures';

const FILES = ['src/a.ts', 'src/b.ts', 'src/c.ts'];

/** A run over three changed files, with one cluster unit per file queued as whole-PR native review sets them up. */
function clusterRun() {
	const logs: string[] = [];

	const run = createRun(
		{ diff: FILES.map((path) => addedFile(path, 3)).join(''), sandboxPath: null },
		{
			onLog: (message) => logs.push(message)
		}
	);

	const units: ReviewUnit[] = run.inventory.files.map((file, index) => ({
		id: `native-${index + 1}`,
		title: file.path,
		reason: 'test',
		scope: [{ path: file.path, hunkIds: file.hunks.map(({ id }) => id) }],
		lenses: ['correctness']
	}));

	run.candidates = [];
	run.units = units;
	run.assignments = units.map((unit) => unitRecord(unit));

	return { run, units, logs };
}

function output(findings: unknown[], unit: ReviewUnit): ReviewerOutput {
	const parsed = parseReviewerOutput({ ...NOTHING, findings, examinedHunks: unit.scope[0].hunkIds });

	if (!parsed) throw new Error('The fixture is not a valid reviewer output.');

	return parsed;
}

test('a failed cluster becomes a coverage gap while the other clusters keep their results', async () => {
	const { run, units, logs } = clusterRun();

	const results = await reviewClusters(run, units, 'm', async (unit) => {
		if (unit.id === 'native-2') throw new Error('Codex stopped responding');

		return unit.id;
	});

	expect(results).toEqual(['native-1', null, 'native-3']);
	expect(run.assignments.map(({ status }) => status)).toEqual(['running', 'error', 'running']);
	expect(run.coverage.summary().partial).toBe(1);
	expect(logs).toContain("src/b.ts failed, so the other clusters' findings stand: Codex stopped responding");
});

test('a stopped review rethrows instead of keeping partial clusters', async () => {
	const { run, units } = clusterRun();

	const pending = reviewClusters(run, units, 'm', async (unit) => {
		if (unit.id !== 'native-1') return unit.id;

		run.controller.abort();

		throw new Error('Model request cancelled');
	});

	await expect(pending).rejects.toThrow('Model request cancelled');
});

test('the review fails when every cluster fails', async () => {
	const { run, units } = clusterRun();

	const pending = reviewClusters(run, units, 'm', async (unit) => {
		throw new Error(`${unit.id} timed out`);
	});

	await expect(pending).rejects.toThrow('native-1 timed out');
});

test('no more than two cluster sessions run at once', async () => {
	const { run, units } = clusterRun();
	let running = 0;
	let peak = 0;

	await reviewClusters(run, units, 'm', async () => {
		peak = Math.max(peak, ++running);
		await Promise.resolve();
		running--;
	});

	expect(peak).toBe(2);
});

test('one defect reported by two clusters publishes as one finding', async () => {
	const { run, units } = clusterRun();
	const ctx = { ...poolContext(run), subagentRequests: 0, onFinished: undefined };
	const results = await reviewClusters(run, units.slice(0, 2), 'm', async (unit) => unit);

	for (const unit of results) {
		if (!unit) continue;

		applyUnitResult(unit, run.assignments, ctx, 'm', output([finding('Value is dropped on update')], unit), []);
	}

	for (const candidate of run.candidates) {
		candidate.verification = { status: 'unverified', outcome: 'not-run', reason: 'self-checked' };
	}

	expect(run.candidates.filter(({ valid }) => valid)).toHaveLength(2);

	expect(consolidateFindings(run.candidates, run.inventory).map(({ title }) => title)).toEqual([
		'Value is dropped on update'
	]);
});
