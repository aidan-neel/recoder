import { expect, test } from 'bun:test';
import type { CandidateFinding } from '../../../../src/review/pipeline/consolidate';
import {
	applyVerifier,
	askVerifier,
	parseVerifier,
	verifierBatches,
	type VerifierVerdict
} from '../../../../src/review/pipeline/harness/native-verifier';

const REACH = { tools: true, base: true };

function claim(id: string, line = 10, file = 'src/a.ts'): CandidateFinding {
	return {
		id,
		candidateId: id,
		valid: true,
		kind: 'bug',
		category: 'correctness',
		severity: 'warning',
		file,
		line,
		title: `Bug ${id}`,
		message: `Bug ${id} breaks.`,
		verification: { status: 'unverified', outcome: 'not-run', reason: 'Not verified.' }
	};
}

const verdict = (id: string, kind: VerifierVerdict['verdict'], duplicateOf?: string): VerifierVerdict => ({
	id,
	verdict: kind,
	reason: 'why',
	duplicateOf
});

test('only confirmed claims stay, and a duplicate shares the fate of the claim it restates', () => {
	const claims = ['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => claim(id));

	applyVerifier(claims, [
		verdict('c1', 'confirmed'),
		verdict('c2', 'refuted'),
		verdict('c3', 'duplicate', 'c1'),
		verdict('c4', 'duplicate', 'c2'),
		verdict('c5', 'unproven')
	]);

	expect(claims.map(({ valid }) => valid)).toEqual([true, false, false, false, false]);
	expect(claims.map(({ coveredBy }) => coveredBy)).toEqual([undefined, undefined, 'c1', 'c2', undefined]);
});

test('claims that name each other as duplicates leave one standing', () => {
	const claims = [claim('c1'), claim('c2'), claim('c3')];

	applyVerifier(claims, [
		verdict('c3', 'duplicate', 'c1'),
		verdict('c2', 'duplicate', 'c1'),
		verdict('c1', 'duplicate', 'c2')
	]);

	expect(claims.map(({ valid }) => valid)).toEqual([true, false, false]);
});

test('an answer that skips an assigned claim is malformed', () => {
	expect(() => parseVerifier({ verdicts: [verdict('c1', 'confirmed')] }, ['c1', 'c2'])).toThrow();
});

test('neighbors in one file share a verifier call', () => {
	const claims = [
		claim('c1', 90),
		claim('c2', 1, 'src/b.ts'),
		claim('c3', 5),
		claim('c4', 91),
		claim('c5', 7),
		claim('c6', 95)
	];

	expect(verifierBatches(claims).map((batch) => batch.map(({ id }) => id))).toEqual([
		['c3', 'c5', 'c1', 'c4', 'c6'],
		['c2']
	]);
});

test('a verifier call that fails keeps its own claims and still applies the other calls', async () => {
	const claims = [1, 2, 3, 4, 5, 6].map((line) => claim(`c${line}`, line));

	await askVerifier(claims, REACH, {
		signal: new AbortController().signal,
		log: () => {},
		async skeptic(prompt, parse) {
			if (prompt.includes('Claims to settle (data):\n[{"id":"c6"')) throw new Error('refused');

			return parse(JSON.stringify({ verdicts: ['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => verdict(id, 'refuted')) }));
		}
	});

	expect(claims.filter(({ valid }) => valid).map(({ id }) => id)).toEqual(['c6']);
});
