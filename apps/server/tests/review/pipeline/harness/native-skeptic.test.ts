import { expect, test } from 'bun:test';
import type { CandidateFinding } from '../../../../src/review/pipeline/consolidate';
import {
	applySkeptic,
	parseSkeptic,
	type VotedCandidate
} from '../../../../src/review/pipeline/harness/native-skeptic';

function voted(id: string, votes: number): VotedCandidate {
	const candidate: CandidateFinding = {
		id,
		candidateId: id,
		valid: true,
		kind: 'bug',
		category: 'correctness',
		severity: 'error',
		file: 'src/a.ts',
		line: 3,
		title: `Bug ${id}`,
		message: `Bug ${id} breaks the contract.`
	};

	return { candidate, votes };
}

const HEAD = 'export function a(x: number) {\n\tif (x < 0) return 0;\n\treturn x;\n}';
const readHead = async (file: string) => (file === 'src/a.ts' ? HEAD : null);

test('verdicts on ids the skeptic was not asked about change nothing', async () => {
	const asked = voted('c1', 1);

	await applySkeptic([asked], parseSkeptic({ verdicts: [{ id: 'c9', verdict: 'drop', reason: 'x' }] }), readHead);

	expect(asked.candidate.valid).toBe(true);
});

test('a consensus drop needs a quote of at least a few words found in the head file', async () => {
	const short = voted('c1', 2);
	const elsewhere = voted('c2', 3);
	const quoted = voted('c3', 2);

	await applySkeptic(
		[short, elsewhere, quoted],
		[
			{ id: 'c1', verdict: 'drop', reason: 'guarded', quote: 'x < 0' },
			{ id: 'c2', verdict: 'drop', reason: 'guarded', quote: 'if (x < 0) return 0;', quoteFile: '../etc/passwd' },
			{ id: 'c3', verdict: 'drop', reason: 'guarded', quote: 'if (x < 0)   return 0;' }
		],
		readHead
	);

	expect([short.candidate.valid, elsewhere.candidate.valid, quoted.candidate.valid]).toEqual([true, true, false]);
});

test("quoting the consensus claim's own flagged line back does not refute it", async () => {
	const flagged = voted('c1', 2);

	flagged.candidate.line = 2;

	await applySkeptic(
		[flagged],
		[{ id: 'c1', verdict: 'drop', reason: 'guarded', quote: 'if (x < 0) return 0;' }],
		readHead
	);

	expect(flagged.candidate.valid).toBe(true);
});

test('a duplicate folds the claim with fewer votes into the other, whichever side the skeptic named', async () => {
	const single = voted('c1', 1);
	const consensus = voted('c2', 3);

	const log = await applySkeptic(
		[single, consensus],
		[{ id: 'c2', verdict: 'duplicate', duplicateOf: 'c1', reason: 'same root cause' }],
		readHead
	);

	expect([single.candidate.valid, single.candidate.dropStage, consensus.candidate.valid]).toEqual([
		false,
		'covered',
		true
	]);

	expect(log).toContain('folded c1 (1 votes) at src/a.ts:3 into c2: same root cause');
});

test('an answer that is not a verdict list is rejected', () => {
	expect(() => parseSkeptic({ findings: [] })).toThrow('valid verdict list');
});
