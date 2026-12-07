import { expect, test } from 'bun:test';
import type { CandidateFinding } from '../../../../src/review/pipeline/consolidate';
import {
	applySkeptic,
	parseSkeptic,
	type SkepticEvidence,
	type VotedCandidate
} from '../../../../src/review/pipeline/harness/native-skeptic';
import { buildInventory } from '../../../../src/review/pipeline/inventory';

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

/** The head above, where the diff added line 3 of `src/a.ts`. */
const head: SkepticEvidence = {
	readHead: async (file: string) => (file === 'src/a.ts' ? HEAD : null),
	inventory: buildInventory(
		'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,4 @@\n export function a(x: number) {\n \tif (x < 0) return 0;\n+\treturn x;\n }\n'
	)
};

test('verdicts on ids the skeptic was not asked about change nothing', async () => {
	const asked = voted('c1', 1);

	await applySkeptic([asked], parseSkeptic({ verdicts: [{ id: 'c9', verdict: 'drop', reason: 'x' }] }), head);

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
		head
	);

	expect([short.candidate.valid, elsewhere.candidate.valid, quoted.candidate.valid]).toEqual([true, true, false]);
});

test("quoting the consensus claim's own flagged line back does not refute it", async () => {
	const flagged = voted('c1', 2);

	flagged.candidate.line = 2;

	await applySkeptic(
		[flagged],
		[{ id: 'c1', verdict: 'drop', reason: 'guarded', quote: 'if (x < 0) return 0;' }],
		head
	);

	expect(flagged.candidate.valid).toBe(true);
});

test('a duplicate folds the claim with fewer votes into the other, whichever side the skeptic named', async () => {
	const single = voted('c1', 1);
	const consensus = voted('c2', 3);

	const log = await applySkeptic(
		[single, consensus],
		[{ id: 'c2', verdict: 'duplicate', duplicateOf: 'c1', reason: 'same root cause' }],
		head
	);

	expect([single.candidate.valid, single.candidate.dropStage, single.candidate.coveredBy]).toEqual([
		false,
		'covered',
		'c2'
	]);

	expect(consensus.candidate.valid).toBe(true);

	expect(log).toContain('folded c1 (1 votes) at src/a.ts:3 into c2: same root cause');
});

test('a single-vote drop stands only on a named failed check the server can hold it to', async () => {
	const [unnamed, inDiff, unquoted, untouched, quoted, vague, shown, inTest] = [
		'c1',
		'c2',
		'c3',
		'c4',
		'c5',
		'c6',
		'c7',
		'c8'
	].map((id) => voted(id, 1));

	untouched.candidate.line = 4;
	inTest.candidate.file = 'tests/a.test.ts';

	await applySkeptic(
		[unnamed, inDiff, unquoted, untouched, quoted, vague, shown, inTest],
		parseSkeptic({
			verdicts: [
				{ id: 'c1', verdict: 'drop', reason: 'the base already did this' },
				{ id: 'c2', verdict: 'drop', ground: 'not-in-diff', reason: 'pre-existing' },
				{ id: 'c3', verdict: 'drop', ground: 'guarded', reason: 'guarded' },
				{ id: 'c4', verdict: 'drop', ground: 'not-in-diff', reason: 'untouched closing brace' },
				{ id: 'c5', verdict: 'drop', ground: 'guarded', reason: 'guarded', quote: 'if (x < 0) return 0;' },
				{ id: 'c6', verdict: 'drop', ground: 'not-concrete', reason: 'the premise is wrong' },
				{ id: 'c7', verdict: 'drop', ground: 'not-concrete', reason: 'harmless', quote: 'if (x < 0) return 0;' },
				{ id: 'c8', verdict: 'drop', ground: 'not-concrete', reason: 'a timing assertion in a test' }
			]
		}),
		head
	);

	const all = [unnamed, inDiff, unquoted, untouched, quoted, vague, shown, inTest];

	expect(all.map(({ candidate }) => candidate.valid)).toEqual([true, true, true, false, false, true, false, false]);

	expect(all.filter(({ candidate }) => !candidate.valid).map(({ candidate }) => candidate.dropStage)).toEqual([
		'skeptic',
		'skeptic',
		'skeptic',
		'skeptic'
	]);

	expect(all.some(({ candidate }) => candidate.refuted)).toBe(false);
});

test('a quote inside the cited lines does not refute a consensus claim because one of its lines repeats elsewhere', async () => {
	const twice =
		'function b(x) {\n\tconst y = x + 1;\n\treturn y;\n}\nfunction c(x) {\n\tconst y = x + 1;\n\treturn y * 2;\n}';

	const flagged = voted('c1', 2);

	flagged.candidate.line = 6;
	flagged.candidate.endLine = 7;

	await applySkeptic(
		[flagged],
		[{ id: 'c1', verdict: 'drop', reason: 'guarded', quote: 'const y = x + 1;\nreturn y * 2;' }],
		{ ...head, readHead: async () => twice }
	);

	expect(flagged.candidate.valid).toBe(true);
});

test('a huge cited range is checked against the diff without enumerating it', async () => {
	const wide = voted('c1', 1);

	wide.candidate.endLine = 2_000_000_000;

	await applySkeptic([wide], [{ id: 'c1', verdict: 'drop', ground: 'not-in-diff', reason: 'untouched' }], head);

	expect(wide.candidate.valid).toBe(true);
});

test('a consensus claim does not fold into a claim in another file', async () => {
	const consensus = voted('c1', 2);
	const elsewhere = voted('c2', 3);

	elsewhere.candidate.file = 'src/b.ts';

	await applySkeptic(
		[consensus, elsewhere],
		[{ id: 'c1', verdict: 'duplicate', duplicateOf: 'c2', reason: 'same' }],
		head
	);

	expect(consensus.candidate.valid).toBe(true);
});

test('an answer that is not a verdict list is rejected', () => {
	expect(() => parseSkeptic({ findings: [] })).toThrow('valid verdict list');
});

test('with close duplicates, the skeptic folds only a like claim within three lines of one file', async () => {
	const [kept, near, far] = [voted('c1', 1), voted('c2', 1), voted('c3', 1)];

	near.candidate.line = 5;
	far.candidate.line = 9;

	await applySkeptic(
		[kept, near, far],
		[
			{ id: 'c2', verdict: 'duplicate', duplicateOf: 'c1', reason: 'same root cause' },
			{ id: 'c3', verdict: 'duplicate', duplicateOf: 'c1', reason: 'same root cause' }
		],
		{ ...head, closeDuplicates: true }
	);

	expect([kept.candidate.valid, near.candidate.coveredBy, far.candidate.valid]).toEqual([true, 'c1', true]);
});
