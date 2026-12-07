import { describe, expect, test } from 'bun:test';
import type { CandidateFinding } from '../../../../src/review/pipeline/consolidate';
import { consolidateFindings } from '../../../../src/review/pipeline/consolidate-merge';
import {
	anchoredInChange,
	applyNativeRepro,
	nativeRepros,
	verifyNativeRepro
} from '../../../../src/review/pipeline/harness/native-verification';
import { buildInventory } from '../../../../src/review/pipeline/inventory';
import type { ProcessOutput } from '../../../../src/util/process';

const check = {
	command: './test.sh',
	expected: 'Return the empty result',
	failureOutput: 'wrong result for empty input'
};

const failure = { stdout: '', stderr: check.failureOutput, code: 1 };
const pass = { stdout: '', stderr: '', code: 0 };
const otherFailure = { stdout: '', stderr: 'AssertionError: expected [] to equal [1]', code: 1 };
const missingSymbol = { stdout: '', stderr: 'TypeError: emptyResult is not a function', code: 1 };

/** A finding the native reviewer raised, before its repro ran. */
function candidate(): CandidateFinding {
	return {
		id: 'c1',
		candidateId: 'c1',
		valid: true,
		kind: 'bug',
		category: 'correctness',
		severity: 'error',
		file: 'src/empty.ts',
		line: 4,
		fingerprint: 'empty-result',
		title: 'Empty input returns the wrong result',
		message: 'The new empty-input branch returns the previous result instead of an empty one.',
		verification: { status: 'unverified', outcome: 'not-run', reason: 'Not verified: self-checked.' }
	};
}

/** Runs the repro with fixed head and base outputs and settles the candidate as the native review does. */
async function settle(head: ProcessOutput, base: ProcessOutput, anchored = false) {
	const settled = candidate();

	const verification = await verifyNativeRepro(
		check,
		async (revision) => (revision === 'head' ? head : base),
		() => 'ev_1',
		anchored
	);

	applyNativeRepro(settled, verification);

	return { settled, published: consolidateFindings([settled], buildInventory('')) };
}

test('keeps optional repros aligned with their finding indices', () => {
	expect(nativeRepros({ findings: [{}, { repro: check }, { repro: { command: '' } }] })).toEqual([
		undefined,
		check,
		undefined
	]);
});

test('records a head assertion only after the same command passes on the base', async () => {
	const calls: string[] = [];

	const result = await verifyNativeRepro(
		check,
		async (revision, command) => {
			calls.push(`${revision}:${command}`);

			return revision === 'head' ? failure : pass;
		},
		() => 'ev_1'
	);

	expect(calls).toEqual(['head:./test.sh', 'base:./test.sh']);

	expect(result).toMatchObject({
		status: 'verified',
		outcome: 'reproduced',
		evidence: { observed: check.failureOutput, evidenceId: 'ev_1', baseline: { exitCode: 0, differs: true } }
	});
});

describe('drops a bug its own repro refutes', () => {
	test.each([
		['the repro passes on the head', pass, failure],
		['the base fails with the same stated assertion', failure, failure]
	])('when %s', async (_case, head, base) => {
		const { settled, published } = await settle(head, base);

		expect(settled).toMatchObject({ valid: false, refuted: true, dropStage: 'refuted' });
		expect(settled.verification?.outcome).toBe('refuted');
		expect(published).toEqual([]);
	});
});

describe('publishes a bug its own repro leaves inconclusive, marked unverified', () => {
	test.each([
		['the head fails without the stated assertion', otherFailure, pass],
		['the base fails on a symbol only the head defines', failure, missingSymbol]
	])('when %s', async (_case, head, base) => {
		const { published } = await settle(head, base);

		expect(published).toHaveLength(1);
		expect(published[0].verification).toMatchObject({ status: 'unverified', outcome: 'inconclusive' });
		expect(published[0]).not.toHaveProperty('publishUnverified');
	});
});

test('keeps a legacy inconclusive verdict out of the findings', () => {
	const legacy = candidate();

	legacy.verification = { status: 'unverified', outcome: 'inconclusive', reason: 'The verifier could not settle it.' };

	expect(consolidateFindings([legacy], buildInventory(''))).toEqual([]);
});

/** A change that adds line 4 of `src/empty.ts` and keeps line 3. */
const ADDS_LINE_4 = [
	'diff --git a/src/empty.ts b/src/empty.ts',
	'--- a/src/empty.ts',
	'+++ b/src/empty.ts',
	'@@ -1,3 +1,4 @@',
	' a',
	' b',
	' c',
	'+d'
].join('\n');

test('a claim is anchored in the change when it sits on an added line or several passes raised it', () => {
	const inventory = buildInventory(ADDS_LINE_4);
	const kept = { ...candidate(), line: 3 };

	expect(anchoredInChange(candidate(), 1, inventory)).toBe(true);
	expect(anchoredInChange(kept, 1, inventory)).toBe(false);
	expect(anchoredInChange(kept, 2, inventory)).toBe(true);
	expect(anchoredInChange({ ...candidate(), side: 'old' }, 1, inventory)).toBe(false);
});

test('an anchored claim whose base fails the same way stays inconclusive instead of falling', async () => {
	const { settled, published } = await settle(failure, failure, true);

	expect(settled.valid).toBe(true);
	expect(settled.verification).toMatchObject({ status: 'unverified', outcome: 'inconclusive' });
	expect(published).toHaveLength(1);
});

test('an anchored claim whose repro passes on the head is still refuted', async () => {
	const { settled } = await settle(pass, failure, true);

	expect(settled).toMatchObject({ valid: false, refuted: true, dropStage: 'refuted' });
});
