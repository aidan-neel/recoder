import { expect, test } from 'bun:test';
import type { CandidateFinding } from '../../../../src/review/pipeline/consolidate';
import { exclusionTrailer } from '../../../../src/review/pipeline/harness/native-exclusion';
import { runEnsemble, type EnsembleCalls } from '../../../../src/review/pipeline/harness/native-samples';
import { buildInventory } from '../../../../src/review/pipeline/inventory';

const inventory = buildInventory('');

const OFF_BY_ONE = {
	title: 'Single-value error reads the second allowed literal',
	message:
		'The formatter reads issue.values[1] instead of issue.values[0], so a single allowed literal prints undefined.'
};

const LOST_RETRY = {
	title: 'Retry counter resets on every reconnect',
	message: 'The reconnect handler sets attempts to zero before the backoff check, so the client retries forever.'
};

function candidate(id: string, line: number, text = OFF_BY_ONE, trigger?: string): CandidateFinding {
	return {
		id,
		candidateId: id,
		valid: true,
		kind: 'bug',
		category: 'correctness',
		severity: 'error',
		file: 'src/locale.ts',
		line,
		...text,
		...(trigger && {
			claim: { trigger, executionPath: [], consequence: 'prints undefined', violatedContract: 'prints the literal' }
		}),
		verification: { status: 'unverified', outcome: 'not-run', reason: 'Not verified.' }
	};
}

interface Seen {
	calls: EnsembleCalls;
	order: string[];
	earlier: (string[] | undefined)[];
	skeptics: number;
}

/** Fake calls whose pass `index` returns `passes[index]` (an Error rejects) after any earlier pass has finished. */
function fake(passes: (CandidateFinding[] | Error)[]): Seen {
	const seen: Seen = { order: [], earlier: [], skeptics: 0, calls: undefined as never };

	seen.calls = {
		signal: new AbortController().signal,
		log: () => {},
		async review(index, earlier) {
			seen.order.push(`start ${index}`);
			seen.earlier.push(earlier?.map(({ id }) => id));
			await Promise.resolve();
			seen.order.push(`end ${index}`);

			const pass = passes[index];

			if (pass instanceof Error) throw pass;

			return { candidates: pass, repros: pass.map(() => undefined) };
		},
		async repro() {},
		async skeptic() {
			seen.skeptics++;
			throw new Error('An exclusion review has no skeptic.');
		},
		readHead: async () => null
	};

	return seen;
}

test('the trailer lists each earlier valid finding with its location, title and trigger, then asks for new ones', () => {
	const dropped = { ...candidate('a2', 40, LOST_RETRY), valid: false };
	const trailer = exclusionTrailer([candidate('a1', 12, OFF_BY_ONE, 'a z.enum with\none literal'), dropped]);

	expect(trailer.split('\n').slice(0, 2)).toEqual([
		'Findings already reported by an earlier pass of this review:',
		'- src/locale.ts:12 — Single-value error reads the second allowed literal (a z.enum with one literal)'
	]);

	expect(trailer).not.toContain(LOST_RETRY.title);
	expect(trailer).toMatch(/do not repeat or rephrase them[\s\S]*"findings":\[\] if none remain\.$/);
});

test('the trailer asks for a careful re-check when the earlier pass raised nothing valid', () => {
	const trailer = exclusionTrailer([{ ...candidate('a1', 12), valid: false }]);

	expect(trailer).toStartWith('An earlier pass found no regressions.');
	expect(trailer).not.toContain('src/locale.ts');
});

test('exclusion passes run one after another, the second told the first pass candidates, with no skeptic', async () => {
	const first = candidate('a1', 12);
	const restated = candidate('b1', 14);
	const sibling = candidate('b2', 40, LOST_RETRY);
	const seen = fake([[first], [restated, sibling]]);

	await runEnsemble(2, inventory, seen.calls, { reprosPerPass: 3, waves: [0, 1] });

	expect(seen.order).toEqual(['start 0', 'end 0', 'start 1', 'end 1']);
	expect(seen.earlier).toEqual([undefined, ['a1']]);
	expect(seen.skeptics).toBe(0);
	expect([first.valid, restated.valid, sibling.valid]).toEqual([true, false, true]);
	expect(restated.coveredBy).toBe('a1');
});

test('after the first exclusion pass fails, the second runs as a plain pass and carries the review', async () => {
	const lone = candidate('b1', 12);
	const seen = fake([new Error('refused'), [lone]]);

	await runEnsemble(2, inventory, seen.calls, { reprosPerPass: 3, waves: [0, 1] });

	expect(seen.earlier).toEqual([undefined, undefined]);
	expect(lone.valid).toBe(true);
});

test('an exclusion pass the review has no time left for is not started, and the first pass still reruns its repro', async () => {
	const first = candidate('a1', 12);
	const seen = fake([[first], []]);
	const reran: string[] = [];

	seen.calls.canRunPass = () => false;

	seen.calls.review = async (index) => {
		seen.order.push(`start ${index}`);

		return { candidates: [first], repros: [{ command: 'true', expected: 'ok', failureOutput: 'bad' }] };
	};

	seen.calls.repro = async (candidate, _repro, votes) => {
		reran.push(`${candidate.id}:${votes}`);
	};

	await runEnsemble(2, inventory, seen.calls, { reprosPerPass: 3, waves: [0, 1] });

	expect(seen.order).toEqual(['start 0']);
	expect(reran).toEqual(['a1:1']);
});

test('a later exclusion pass that restates an earlier claim adds no vote to its repro', async () => {
	const first = candidate('a1', 12);
	const restated = candidate('b1', 14);
	const seen = fake([[first], [restated]]);
	const votes: number[] = [];
	const review = seen.calls.review;

	seen.calls.review = async (index, earlier) => {
		const pass = await review(index, earlier);

		return { ...pass, repros: [{ command: 'true', expected: 'ok', failureOutput: 'bad' }] };
	};

	seen.calls.repro = async (_candidate, _repro, count) => {
		votes.push(count);
	};

	await runEnsemble(2, inventory, seen.calls, { reprosPerPass: 3, waves: [0, 1] });

	expect(restated.coveredBy).toBe('a1');
	expect(votes).toEqual([1]);
});

test('passes of one wave run together, and the next wave is told every candidate of the first', async () => {
	const seen = fake([[candidate('a1', 12)], [candidate('b1', 40, LOST_RETRY)], []]);

	await runEnsemble(3, inventory, seen.calls, { reprosPerPass: 3, waves: [0, 0, 1] });

	expect(seen.order.slice(0, 2)).toEqual(['start 0', 'start 1']);
	expect(seen.earlier).toEqual([undefined, undefined, ['a1', 'b1']]);
});
