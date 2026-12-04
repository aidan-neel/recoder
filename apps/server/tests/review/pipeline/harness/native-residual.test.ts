import { expect, test } from 'bun:test';
import { consolidateFindings } from '../../../../src/review/pipeline/consolidate-merge';
import { createRun, poolContext } from '../../../../src/review/pipeline/harness/context';
import { nativePatch } from '../../../../src/review/pipeline/harness/native-prompt';
import {
	residualUnit,
	runResidualPass,
	unconfirmedHunks
} from '../../../../src/review/pipeline/harness/native-residual';
import { applyUnitResult } from '../../../../src/review/pipeline/harness/unit-result';
import { parseReviewerOutput, type ReviewerOutput } from '../../../../src/review/pipeline/reviewer';
import { unitRecord, type ReviewUnit } from '../../../../src/review/pipeline/units';
import { DIFF, finding, HUNK, NOTHING, TWO_HUNK_DIFF } from '../harness-fixtures';

/** A run of `diff` with the first-pass unit and the second-pass unit queued, as whole-PR native review sets them up. */
function nativeRun(diff = DIFF) {
	const logs: string[] = [];
	const run = createRun({ diff, sandboxPath: null }, { onLog: (message) => logs.push(message) });
	const patch = nativePatch(run.inventory);

	const unit: ReviewUnit = {
		id: 'native',
		title: 'Native review',
		reason: 'test',
		scope: patch.files.map((file) => ({ path: file.path, hunkIds: file.hunks.map(({ id }) => id) })),
		lenses: ['correctness']
	};

	const second = residualUnit(unit);

	run.candidates = [];
	run.units = [unit, second];
	run.assignments = [{ ...unitRecord(unit), status: 'running' }, unitRecord(second)];

	return { run, patch, unit, second, logs };
}

function output(findings: unknown[], examinedHunks = [HUNK]): ReviewerOutput {
	const parsed = parseReviewerOutput({ ...NOTHING, findings, examinedHunks });

	if (!parsed) throw new Error('The fixture is not a valid reviewer output.');

	return parsed;
}

function apply(run: ReturnType<typeof nativeRun>['run'], unit: ReviewUnit, result: ReviewerOutput) {
	applyUnitResult(
		unit,
		run.assignments,
		{ ...poolContext(run), subagentRequests: 0, onFinished: undefined },
		'm',
		result,
		[]
	);

	for (const candidate of run.candidates) {
		if (candidate.valid) candidate.verification = { status: 'unverified', outcome: 'not-run', reason: 'self-checked' };
	}
}

test('the second pass is pointed at hunks the first pass did not list, or listed with a gap', () => {
	const { patch } = nativeRun(TWO_HUNK_DIFF);
	const [firstHunk, secondHunk] = patch.hunks;

	const listedBoth = output([], [firstHunk.id, secondHunk.id]);

	expect(unconfirmedHunks(listedBoth, patch)).toEqual([]);
	expect(unconfirmedHunks(output([], [firstHunk.id]), patch)).toEqual([secondHunk.header]);

	expect(unconfirmedHunks({ ...listedBoth, gaps: [{ hunkId: firstHunk.id, reason: 'too long' }] }, patch)).toEqual([
		`${firstHunk.header} (gap: too long)`
	]);
});

test('a second pass that restates a first-pass finding merges into it, and a distinct defect on the same line stays', () => {
	const { run, unit, second } = nativeRun();

	apply(run, unit, output([finding('Value is dropped on update')]));

	const restated = {
		...finding('Value is dropped on update'),
		body: 'The update loses the stored value.',
		claim: { ...finding('').claim, consequence: 'The old value is lost after the change' }
	};

	const distinct = {
		...finding('Counter overflows past the limit'),
		claim: {
			trigger: 'A count above the 32-bit limit',
			executionPath: [{ file: 'src/a.ts', line: 1, note: 'the increment' }],
			consequence: 'The counter wraps to a negative number',
			violatedContract: 'Counts stay non-negative'
		}
	};

	apply(run, second, output([restated, distinct]));

	const published = consolidateFindings(run.candidates, run.inventory);

	expect(published.map(({ title }) => title).sort()).toEqual([
		'Counter overflows past the limit',
		'Value is dropped on update'
	]);
});

test('a failed second pass keeps the first pass and says why', async () => {
	const { run, second, logs } = nativeRun();

	const result = await runResidualPass(run, second, async () => {
		throw new Error('Model request cancelled');
	});

	expect(result).toBeNull();
	expect(run.assignments.find(({ id }) => id === second.id)?.status).toBe('error');
	expect(logs).toContain("Second discovery pass failed, so the first pass's findings stand: Model request cancelled");
});

test('a stopped review stops the second pass instead of falling back', async () => {
	const { run, second } = nativeRun();

	const stopped = runResidualPass(run, second, async () => {
		run.controller.abort();
		throw new Error('aborted');
	});

	await expect(stopped).rejects.toThrow();
});

test('the second pass is skipped without a model call when the review has none left', async () => {
	const { run, second } = nativeRun();
	let called = false;

	while (run.budget.canSpend(1, { consumeReserve: true })) run.budget.spend();

	const result = await runResidualPass(run, second, async () => {
		called = true;

		return 'answer';
	});

	expect(result).toBeNull();
	expect(called).toBe(false);
	expect(run.assignments.find(({ id }) => id === second.id)?.status).toBe('skipped');
});
