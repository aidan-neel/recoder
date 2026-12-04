import { expect, test } from 'bun:test';
import { consolidateFindings } from '../../../../src/review/pipeline/consolidate-merge';
import { createRun, poolContext } from '../../../../src/review/pipeline/harness/context';
import { lensContribution, lensPasses, runLensPasses } from '../../../../src/review/pipeline/harness/native-lenses';
import { nativePatch, nativePrompt } from '../../../../src/review/pipeline/harness/native-prompt';
import { applyUnitResult } from '../../../../src/review/pipeline/harness/unit-result';
import { parseReviewerOutput, type ReviewerOutput } from '../../../../src/review/pipeline/reviewer';
import { unitRecord, type ReviewUnit } from '../../../../src/review/pipeline/units';
import { DIFF, finding, HUNK, NOTHING } from '../harness-fixtures';

/** A whole-PR native run of `DIFF` with both lens passes queued, as `reviewWholePr` sets them up. */
function lensRun(cancel = new AbortController()) {
	const logs: string[] = [];
	const run = createRun({ diff: DIFF, sandboxPath: null, signal: cancel.signal }, { onLog: (line) => logs.push(line) });
	const patch = nativePatch(run.inventory);

	const unit: ReviewUnit = {
		id: 'native',
		title: 'Native review',
		reason: 'test',
		scope: patch.files.map((file) => ({ path: file.path, hunkIds: file.hunks.map(({ id }) => id) })),
		lenses: ['correctness']
	};

	const passes = lensPasses(unit);

	const prompts = passes.map((pass) => ({
		unit: pass.unit,
		prompt: nativePrompt(run, patch, ['correctness'], { compact: true, depth: pass.depth })
	}));

	run.candidates = [];
	run.units = passes.map((pass) => pass.unit);
	run.assignments = run.units.map((item) => unitRecord(item));

	return { run, patch, passes, prompts, logs, cancel };
}

function output(findings: unknown[]): ReviewerOutput {
	const parsed = parseReviewerOutput({ ...NOTHING, findings, examinedHunks: [HUNK] });

	if (!parsed) throw new Error('The fixture is not a valid reviewer output.');

	return parsed;
}

/**
 * Runs both lenses, answering each call with `answer` (given the call's index and the run), and reports
 * what happened to the second lens.
 */
async function secondLens(answer: (call: number, run: ReturnType<typeof lensRun>['run']) => ReviewerOutput) {
	const { run, passes, prompts, logs } = lensRun();
	let calls = 0;
	const results = await runLensPasses(run, prompts, async () => answer(calls++, run));
	const status = run.assignments.find((assignment) => assignment.id === passes[1].unit.id)?.status;

	return { results, calls, status, logs };
}

const STALE = () => output([finding('Stale cursor survives the reset')]);

test('each lens gets the same prompt with its own depth, and the second never sees the first lens findings', async () => {
	const { run, passes, prompts } = lensRun();
	const seen: string[] = [];

	const results = await runLensPasses(run, prompts, async (prompt) => {
		seen.push(prompt);

		return output(seen.length === 1 ? [finding('Stale cursor survives the reset')] : []);
	});

	const [logic, contracts] = passes.map((pass) => pass.depth ?? '');

	expect(results.map((result) => result?.findings.length)).toEqual([1, 0]);
	expect(seen).toHaveLength(2);
	expect(seen[0]).toContain(logic);
	expect(seen[0]).not.toContain(contracts);
	expect(seen[1]).toContain(contracts);
	expect(seen[1]).not.toContain('Stale cursor survives the reset');
	expect(seen[0].replace(logic, '')).toBe(seen[1].replace(contracts, ''));
});

test('a prompt without a lens keeps the single-pass audit with no depth lens', () => {
	const { run, patch } = lensRun();

	expect(nativePrompt(run, patch, ['correctness'], { compact: true })).not.toContain('Depth lens');
});

test('a lens that fails keeps the other lens findings and records why', async () => {
	const { results, status, logs } = await secondLens((call) => {
		if (call === 1) throw new Error('Attempt timed out after 300 seconds');

		return STALE();
	});

	expect(results.map((result) => result?.findings.length ?? null)).toEqual([1, null]);
	expect(status).toBe('error');

	expect(logs).toContain(
		"Contracts lens failed, so the other lens's findings stand: Attempt timed out after 300 seconds"
	);
});

test('the review deadline during the second lens keeps the first lens result', async () => {
	const { results, status } = await secondLens((call, run) => {
		if (call === 0) return STALE();

		run.controller.abort();
		throw new Error('aborted');
	});

	expect(results.map((result) => result?.findings.length ?? null)).toEqual([1, null]);
	expect(status).toBe('error');
});

test('the deadline before the second lens starts skips its call', async () => {
	const { results, calls, status } = await secondLens((_, run) => {
		run.controller.abort();

		return STALE();
	});

	expect({ calls, second: results[1], status }).toEqual({ calls: 1, second: null, status: 'error' });
});

test('the developer cancelling stops the lenses instead of falling back', async () => {
	const { run, prompts, cancel } = lensRun();
	let call = 0;

	const stopped = runLensPasses(run, prompts, async () => {
		if (call++ === 0) return output([]);

		cancel.abort();
		run.controller.abort();
		throw new Error('cancelled');
	});

	await expect(stopped).rejects.toThrow('cancelled');
});

test('the review fails with the first error when no lens returns', async () => {
	const { run, prompts } = lensRun();
	let call = 0;

	const failed = runLensPasses(run, prompts, async () => {
		throw new Error(call++ === 0 ? 'first lens broke' : 'second lens broke');
	});

	await expect(failed).rejects.toThrow('first lens broke');
});

test('the second lens is skipped without a model call when the review has none left', async () => {
	const { results, calls, status } = await secondLens((_, run) => {
		while (run.budget.canSpend(1, { consumeReserve: true })) run.budget.spend();

		return output([]);
	});

	expect({ calls, second: results[1], status }).toEqual({ calls: 1, second: null, status: 'skipped' });
});

test('lens contribution counts findings raised by one lens alone and by both', () => {
	const { run, passes } = lensRun();
	const ctx = { ...poolContext(run), subagentRequests: 0, onFinished: undefined };

	const overflow = {
		...finding('Counter overflows past the limit'),
		claim: {
			trigger: 'A count above the 32-bit limit',
			executionPath: [{ file: 'src/a.ts', line: 1, note: 'the increment' }],
			consequence: 'The counter wraps to a negative number',
			violatedContract: 'Counts stay non-negative'
		}
	};

	applyUnitResult(passes[0].unit, run.assignments, ctx, 'm', output([finding('Value is dropped on update')]), []);

	applyUnitResult(
		passes[1].unit,
		run.assignments,
		ctx,
		'm',
		output([finding('Value is dropped on update'), overflow]),
		[]
	);

	for (const candidate of run.candidates) {
		candidate.verification = { status: 'unverified', outcome: 'not-run', reason: 'self-checked' };
	}

	const published = consolidateFindings(run.candidates, run.inventory);

	expect(lensContribution(published, run.candidates, passes)).toEqual({
		'native-logic': 0,
		'native-contracts': 1,
		both: 1
	});
});
