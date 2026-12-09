import { describe, expect, test } from 'bun:test';
import { timedOutError } from '../../../../src/models/llm/errors';
import type { CandidateFinding } from '../../../../src/review/pipeline/consolidate';
import { mergeSamples, runEnsemble, type EnsembleCalls } from '../../../../src/review/pipeline/harness/native-samples';
import type { NativeLensId } from '../../../../src/review/pipeline/harness/native-lenses';
import type { SkepticVerdict } from '../../../../src/review/pipeline/harness/native-skeptic';
import type { NativeRepro } from '../../../../src/review/pipeline/harness/native-verification';
import { buildInventory } from '../../../../src/review/pipeline/inventory';

const inventory = buildInventory('');

const OFF_BY_ONE = {
	title: 'Armenian locale reads the second allowed literal for a single-value error',
	message:
		'The formatter reads issue.values[1] instead of issue.values[0], so a single allowed literal prints undefined.'
};

const MISSING_ESCAPE = {
	title: 'Hostname with a trailing at sign raises IndexError in replace',
	message: 'An empty netloc makes hostname[-1] index an empty string, so replace raises IndexError for relative URLs.'
};

function candidate(id: string, line: number, text = OFF_BY_ONE): CandidateFinding {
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
		verification: { status: 'unverified', outcome: 'not-run', reason: 'Not verified.' }
	};
}

const REPRO: NativeRepro = {
	command: 'bun test locale',
	expected: 'prints the literal',
	failureOutput: 'Expected "a"'
};

interface Harness {
	calls: EnsembleCalls;
	reviews: number[];
	repros: string[];
	skeptics: string[];
	logs: string[];
}

/** Fake calls: pass `index` returns `passes[index]` (an Error rejects), and the skeptic answers `verdicts`. */
function harness(
	passes: (CandidateFinding[] | Error)[],
	verdicts: SkepticVerdict[] | Error = [],
	repros: Record<string, NativeRepro> = {},
	reproduced: string[] = []
): Harness {
	const seen: Harness = { reviews: [], repros: [], skeptics: [], logs: [], calls: undefined as never };

	seen.calls = {
		signal: new AbortController().signal,
		log: (line) => seen.logs.push(line),
		async review(index) {
			seen.reviews.push(index);

			const pass = passes[index];

			if (pass instanceof Error) throw pass;

			return { candidates: pass, repros: pass.map(({ id }) => repros[id]) };
		},
		async repro(lead) {
			seen.repros.push(lead.id);
			if (reproduced.includes(lead.id))
				lead.verification = { status: 'verified', outcome: 'reproduced', method: 'run', reason: 'reproduced' };
		},
		async skeptic(prompt, parse) {
			seen.skeptics.push(prompt);
			if (verdicts instanceof Error) throw verdicts;

			return parse(JSON.stringify({ verdicts }));
		},
		readHead: async () => 'if (issue.values.length === 1)\n\treturn issue.values[0];'
	};

	return seen;
}

test('one pass makes a single review call and never merges or asks the skeptic', async () => {
	const lone = candidate('a1', 10);
	const fake = harness([[lone]], [{ id: 'a1', verdict: 'drop', reason: 'no' }], { a1: REPRO });

	await runEnsemble(1, inventory, fake.calls);

	expect(fake.reviews).toEqual([0]);
	expect(fake.repros).toEqual(['a1']);
	expect(fake.skeptics).toEqual([]);
	expect(lone.valid).toBe(true);
});

test('three passes reporting one bug merge into one lead holding three votes', () => {
	const reports = [candidate('a1', 10), candidate('b1', 12), candidate('c1', 18)];
	const clusters = mergeSamples([[reports[0]], [reports[1]], [reports[2]]], inventory);

	expect(clusters).toHaveLength(1);
	expect(clusters[0].lead.id).toBe('a1');
	expect(clusters[0].members).toHaveLength(3);

	expect(reports.slice(1).map(({ valid, dropStage, coveredBy }) => [valid, dropStage, coveredBy])).toEqual([
		[false, 'covered', 'a1'],
		[false, 'covered', 'a1']
	]);
});

test('different claims near each other, and two reports from one pass, stay apart', () => {
	const clusters = mergeSamples(
		[[candidate('a1', 10), candidate('a2', 11)], [candidate('b1', 12, MISSING_ESCAPE)]],
		inventory
	);

	expect(clusters.map(({ lead, members }) => [lead.id, members.length])).toEqual([
		['a1', 1],
		['a2', 1],
		['b1', 1]
	]);
});

test('the same claim more than ten lines away stays a separate report', () => {
	const clusters = mergeSamples([[candidate('a1', 10)], [candidate('b1', 21)]], inventory);

	expect(clusters).toHaveLength(2);
});

test('the skeptic runs once and drops a quoted singleton while a consensus claim it cannot quote stays', async () => {
	const consensus = [candidate('a1', 10), candidate('b1', 10)];
	const singleton = candidate('c1', 40, MISSING_ESCAPE);

	const fake = harness(
		[[consensus[0]], [consensus[1], singleton], []],
		[
			{ id: 'a1', verdict: 'drop', reason: 'guarded', quote: 'a line that is not on the head at all' },
			{
				id: 'c1',
				verdict: 'drop',
				ground: 'not-concrete',
				reason: 'an empty netloc never reaches replace',
				quote: 'if (issue.values.length === 1)'
			}
		]
	);

	await runEnsemble(3, inventory, fake.calls);

	expect(fake.reviews).toEqual([0, 1, 2]);
	expect(fake.skeptics).toHaveLength(1);
	expect(fake.skeptics[0]).toContain('"votes":"2/3"');
	expect(consensus[0].valid).toBe(true);
	expect(consensus[0].verification?.reason).toContain('2 of 3');
	expect([singleton.valid, singleton.dropStage, singleton.refuted]).toEqual([false, 'skeptic', undefined]);
});

test('a consensus claim falls when the skeptic quotes head lines that guard it', async () => {
	const reports = [candidate('a1', 10), candidate('b1', 10)];
	const quote = 'if (issue.values.length === 1)\n  return issue.values[0];';

	const fake = harness([[reports[0]], [reports[1]]], [{ id: 'a1', verdict: 'drop', reason: 'guarded', quote }]);

	await runEnsemble(2, inventory, fake.calls);

	expect(reports[0].valid).toBe(false);
});

test('the skeptic is skipped when no pass raised a candidate or every claim reproduced', async () => {
	const empty = harness([[], [], []]);

	await runEnsemble(3, inventory, empty.calls);
	expect(empty.skeptics).toEqual([]);

	const proven = harness([[candidate('a1', 10)], [candidate('b1', 10)]], [], { a1: REPRO }, ['a1']);

	await runEnsemble(2, inventory, proven.calls);
	expect(proven.repros).toEqual(['a1']);
	expect(proven.skeptics).toEqual([]);
});

test('a claim reruns the repro of a later report when its lead gave none', async () => {
	const fake = harness([[candidate('a1', 10)], [candidate('b1', 10)]], [], { b1: REPRO });

	await runEnsemble(2, inventory, fake.calls);

	expect(fake.repros).toEqual(['a1']);
});

test('a skeptic that fails keeps every candidate and the review goes on', async () => {
	const lone = candidate('a1', 10);
	const fake = harness([[lone], []], new Error('timed out'));

	await runEnsemble(2, inventory, fake.calls);

	expect(lone.valid).toBe(true);
	expect(fake.logs.at(-1)).toContain('Native skeptic failed');
});

test('a failed pass is logged and the others carry the review; only all failing fails it', async () => {
	const lone = candidate('b1', 10);
	const fake = harness([new Error('rate limited'), [lone], []]);

	await runEnsemble(3, inventory, fake.calls);

	expect(fake.logs[0]).toBe('Native pass 1 of 3 failed: rate limited');
	expect(fake.skeptics[0]).toContain('"votes":"1/2"');

	const broken = harness([new Error('first'), new Error('second')]);

	await expect(runEnsemble(2, inventory, broken.calls)).rejects.toThrow('first');
});

test('a malformed skeptic answer is asked for once more and the second answer applies', async () => {
	const lone = candidate('a1', 10);
	const fake = harness([[lone], []]);

	const answers = [
		'{"verdicts": [',
		JSON.stringify({ verdicts: [{ id: 'a1', verdict: 'drop', ground: 'not-in-diff', reason: 'unreachable' }] })
	];

	fake.calls.skeptic = async (prompt, parse) => {
		fake.skeptics.push(prompt);

		return parse(answers[fake.skeptics.length - 1]);
	};

	await runEnsemble(2, inventory, fake.calls);

	expect(fake.skeptics).toHaveLength(2);
	expect(lone.valid).toBe(false);
});

test('an observation and a bug near each other stay apart', () => {
	const note = { ...candidate('a1', 10), tier: 'fyi' as const };
	const clusters = mergeSamples([[note], [candidate('b1', 10)]], inventory);

	expect(clusters.map(({ lead }) => lead.id)).toEqual(['a1', 'b1']);
});

test('a claim never reruns the repro of a security report merged into it', async () => {
	const fake = harness([[candidate('a1', 10)], [{ ...candidate('b1', 10), category: 'security' }]], [], { b1: REPRO });

	await runEnsemble(2, inventory, fake.calls);

	expect(fake.repros).toEqual([]);
});

test('a review cancelled while the skeptic reads the head fails instead of finishing', async () => {
	const controller = new AbortController();

	const fake = harness(
		[[candidate('a1', 10)], []],
		[{ id: 'a1', verdict: 'drop', ground: 'guarded', reason: 'x', quote: 'if (issue.values.length === 1)' }]
	);

	fake.calls.signal = controller.signal;

	fake.calls.readHead = async () => {
		controller.abort();

		return null;
	};

	await expect(runEnsemble(2, inventory, fake.calls)).rejects.toThrow();
});

const DROP: SkepticVerdict[] = [{ id: 'a1', verdict: 'drop', ground: 'not-in-diff', reason: 'untouched code' }];

/** Runs two passes where only the first raises `lone`, with `lenses` as the passes' lenses; returns the skeptic prompt. */
async function singleVote(lone: CandidateFinding, lenses: (NativeLensId | undefined)[]) {
	const fake = harness([[lone], []], DROP);

	await runEnsemble(2, inventory, fake.calls, {
		reprosPerPass: 3,
		lensOf: (index) => lenses[index],
		skeptic: { lenses: true }
	});

	return fake.skeptics[0];
}

test('a single vote from the only pass whose lens covers its category needs a refuting quote to fall', async () => {
	const owned = candidate('a1', 10);

	expect(await singleVote(owned, ['logic', 'state'])).toContain('"votes":"1/2","presumed":true');
	expect(owned.valid).toBe(true);

	const plain = candidate('a1', 10);

	await runEnsemble(2, inventory, harness([[plain], []], DROP).calls);

	expect(plain.valid).toBe(false);
});

describe('a single vote faces the skeptic when another answered pass also covered its category', () => {
	test.each([
		['a pass with no lens', 'correctness', [undefined]],
		['a lens that owns the category too', 'intent-mismatch', ['contracts']]
	] as const)('such as %s', async (_case, category, others) => {
		const lone = { ...candidate('a1', 10), category };

		expect(await singleVote(lone, ['logic', ...others])).toContain('"votes":"1/2","presumed":false');
		expect(lone.valid).toBe(false);
	});
});

/** A diverse two-pass ensemble whose first pass fails once with `error`; returns the passes run and failed. */
async function failOnce(error: Error, canRetry = true) {
	const fake = harness([[candidate('a1', 10)], [candidate('b1', 40, MISSING_ESCAPE)]]);
	const review = fake.calls.review;
	const failed: number[] = [];
	let first = true;

	fake.calls.failed = (index) => failed.push(index);
	fake.calls.canRunPass = () => canRetry;

	fake.calls.review = async (index) => {
		if (index === 0 && first) {
			first = false;
			throw error;
		}

		return review(index);
	};

	await runEnsemble(2, inventory, fake.calls, { reprosPerPass: 3, diverse: true });

	return { reviews: fake.reviews, failed, logs: fake.logs, skeptics: fake.skeptics };
}

test('a diverse pass that failed quickly runs once more and its claims count', async () => {
	const rerun = await failOnce(new Error('cyber filter'));

	expect(rerun).toMatchObject({ reviews: [1, 0], failed: [] });
	expect(rerun.logs[0]).toBe('Native pass 1 of 2 failed, so it runs once more: cyber filter');
	expect(rerun.skeptics[0]).toContain('"id":"a1"');
});

test('a diverse pass that timed out or was cancelled is never run again', async () => {
	expect(await failOnce(timedOutError(300_000))).toMatchObject({ reviews: [1], failed: [0] });
	expect(await failOnce(new Error('Model request cancelled'))).toMatchObject({ reviews: [1], failed: [0] });
});

test('a diverse pass that failed quickly is not run again once the review has no time or calls left', async () => {
	expect(await failOnce(new Error('cyber filter'), false)).toMatchObject({ reviews: [1], failed: [0] });
});

test('a repro rerun hears how many passes raised its claim', async () => {
	const fake = harness([[candidate('a1', 10)], [candidate('b1', 10)]], [], { a1: REPRO });
	const votes: number[] = [];

	fake.calls.repro = async (_lead, _repro, count) => {
		votes.push(count);
	};

	await runEnsemble(2, inventory, fake.calls);

	expect(votes).toEqual([2]);
});
